// Focused tests for the 7-workspace local-app console redesign, route table,
// global UX affordances, and fixed frontend bugs.
// No browser, no network, no external dependencies: every fetch is faked in-process.

import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { defaultConfig, publicConfig } from "../src/config.js";
import {
  CONSOLE_COMMANDS,
  LEGACY_VIEW_PATHS,
  PAGE_TITLES,
  ROBOT_PURPOSES,
  ROOT_KEYS,
  ROOT_TITLES,
  SECTION_ROUTES,
  buildPath,
  legacyViewToPath,
  parseRoute,
  routeForSection,
  routeKey,
} from "../public/task-routes.js";

const testDir = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(testDir, "..");
const indexPath = path.join(projectRoot, "public", "index.html");
const appPath = path.join(projectRoot, "public", "app.js");

const html = await readFile(indexPath, "utf8");
const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]));

function appModuleUrl(label) {
  const url = pathToFileURL(appPath);
  url.search = `?console-redesign=${encodeURIComponent(label)}`;
  return url.href;
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    text: async () => JSON.stringify(payload),
    json: async () => payload,
  };
}

function makeStubNode(tag = "DIV") {
  const listeners = new Map();
  const attributes = new Map();
  const classes = new Set();
  const node = {
    tagName: String(tag).toUpperCase(),
    listeners,
    attributes,
    parentElement: null,
    children: [],
    dataset: {},
    style: {},
    files: [],
    options: [],
    textContent: "",
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    open: false,
    id: "",
    name: "",
    type: "",
    title: "",
    src: "",
    alt: "",
    scrollTop: 0,
    get className() {
      return [...classes].join(" ");
    },
    set className(value) {
      classes.clear();
      for (const token of String(value ?? "").split(/\s+/).filter(Boolean)) {
        classes.add(token);
      }
    },
    get childElementCount() {
      return this.children.length;
    },
    get lastElementChild() {
      return this.children[this.children.length - 1] ?? null;
    },
    classList: {
      add(...tokens) {
        for (const token of tokens) if (token) classes.add(token);
      },
      remove(...tokens) {
        for (const token of tokens) classes.delete(token);
      },
      toggle(token, force) {
        if (force === undefined) {
          if (classes.has(token)) {
            classes.delete(token);
            return false;
          }
          classes.add(token);
          return true;
        }
        if (force) classes.add(token);
        else classes.delete(token);
        return Boolean(force);
      },
      contains(token) {
        return classes.has(token);
      },
    },
    addEventListener(type, handler) {
      const list = listeners.get(type) || [];
      list.push(handler);
      listeners.set(type, list);
    },
    removeEventListener(type, handler) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter((entry) => entry !== handler),
      );
    },
    setAttribute(name, value) {
      attributes.set(name, String(value));
      if (name === "open") this.open = true;
    },
    removeAttribute(name) {
      attributes.delete(name);
      if (name === "open") this.open = false;
    },
    getAttribute(name) {
      return attributes.has(name) ? attributes.get(name) : null;
    },
    append(...items) {
      for (const item of items) {
        if (item && typeof item === "object") {
          if (item.parentElement && item.parentElement !== this) {
            item.parentElement.removeChild(item);
          }
          item.parentElement = this;
        }
        this.children.push(item);
      }
    },
    prepend(...items) {
      for (const item of items) {
        if (item && typeof item === "object") {
          if (item.parentElement && item.parentElement !== this) {
            item.parentElement.removeChild(item);
          }
          item.parentElement = this;
        }
      }
      this.children.unshift(...items);
    },
    appendChild(child) {
      this.append(child);
      return child;
    },
    removeChild(child) {
      this.children = this.children.filter((item) => item !== child);
      if (child && typeof child === "object" && child.parentElement === this) {
        child.parentElement = null;
      }
      return child;
    },
    insertBefore(child, ref) {
      if (child && typeof child === "object") {
        if (child.parentElement && child.parentElement !== this) {
          child.parentElement.removeChild(child);
        }
        child.parentElement = this;
      }
      const index = this.children.indexOf(ref);
      if (index >= 0) this.children.splice(index, 0, child);
      else this.children.push(child);
      return child;
    },
    replaceChildren(...items) {
      for (const old of this.children) {
        if (old && typeof old === "object" && old.parentElement === this) {
          old.parentElement = null;
        }
      }
      this.children = [];
      this.append(...items);
    },
    remove() {
      this.parentElement?.removeChild(this);
    },
    focus() {},
    click() {
      for (const handler of listeners.get("click") ?? []) {
        handler({ preventDefault() {}, target: this });
      }
    },
    scrollIntoView() {},
    showModal() {
      this.open = true;
      this.hidden = false;
    },
    close() {
      this.open = false;
      for (const handler of listeners.get("close") ?? []) {
        handler({ target: this });
      }
    },
    reset() {},
    submit() {},
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector) {
      const results = [];
      const selectors = String(selector)
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      const visit = (current) => {
        for (const child of current.children ?? []) {
          if (!child || typeof child !== "object") continue;
          if (selectors.some((sel) => matchesSimpleSelector(child, sel))) {
            results.push(child);
          }
          visit(child);
        }
      };
      visit(this);
      return results;
    },
  };
  return node;
}

function camelDataKey(kebab) {
  return kebab.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function matchesSingleToken(node, token) {
  if (!token) return false;
  if (token.startsWith("#")) return node.id === token.slice(1);
  if (token.startsWith(".")) {
    return token
      .slice(1)
      .split(".")
      .every((cls) => node.classList.contains(cls));
  }
  const attrMatch = token.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
  if (attrMatch) {
    const [, attr, expected] = attrMatch;
    if (attr.startsWith("data-")) {
      const key = camelDataKey(attr.slice(5));
      if (!(key in node.dataset)) return false;
      return expected === undefined ? true : String(node.dataset[key]) === expected;
    }
    const actual = node.getAttribute(attr);
    if (actual === null) return false;
    return expected === undefined ? true : actual === expected;
  }
  return node.tagName === token.toUpperCase();
}

function matchesSimpleSelector(node, selector) {
  // Handle compound selectors like ".cmd-item.is-selected" or "button[data-purpose]"
  const parts = selector.match(/(#[A-Za-z0-9_-]+|\.[A-Za-z0-9_-]+|\[[^\]]+\]|[A-Za-z0-9_-]+)/g);
  if (!parts || parts.join("") !== selector) return false;
  return parts.every((part) => matchesSingleToken(node, part));
}

function flattenText(node) {
  if (!node) return "";
  return [node.textContent ?? "", ...(node.children ?? []).map(flattenText)].join(" ");
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  const writes = [];
  return {
    map,
    writes,
    getItem(key) {
      return map.has(key) ? map.get(key) : null;
    },
    setItem(key, value) {
      map.set(key, String(value));
      writes.push({ op: "set", key, value: String(value) });
    },
    removeItem(key) {
      map.delete(key);
      writes.push({ op: "remove", key });
    },
  };
}

function baseConfig(overrides = {}) {
  const cfg = publicConfig(structuredClone(defaultConfig));
  return {
    ...cfg,
    ...overrides,
    ai: { ...cfg.ai, ...(overrides.ai ?? {}) },
    policy: { ...cfg.policy, ...(overrides.policy ?? {}) },
    bridges: { ...cfg.bridges, ...(overrides.bridges ?? {}) },
  };
}

async function bootHarness({
  label,
  hash = "#/home",
  sessionInit = { "clotho.console.token": "test-token" },
  localInit = {},
  confirm = () => true,
  fetchHandler,
  configureDom,
}) {
  const nodes = new Map();
  const nodeFor = (selector) => {
    if (!nodes.has(selector)) {
      const node = makeStubNode();
      if (selector.startsWith("#")) node.id = selector.slice(1);
      nodes.set(selector, node);
    }
    return nodes.get(selector);
  };

  // Pre-seed key structural nodes that querySelectorAll or parentElement depend on.
  const presetButtons = ["quiet", "balanced", "active"].map((name) => {
    const button = makeStubNode("BUTTON");
    button.dataset.preset = name;
    return button;
  });
  const purposeButtons = ROBOT_PURPOSES.map((purpose) => {
    const button = makeStubNode("BUTTON");
    button.dataset.purpose = purpose;
    nodeFor("#purposeNav").append(button);
    return button;
  });
  const configFieldsets = ["model", "persona", "interaction", "space", "connection"].map(
    (purpose) => {
      const fs = makeStubNode("FIELDSET");
      fs.dataset.purpose = purpose;
      nodeFor("#configForm").append(fs);
      return fs;
    },
  );
  const taskPages = [
    "home",
    "connections-status",
    "connections-config",
    "activity-list",
    "activity-detail",
    "objects-detail",
    "objects-memory",
    "objects-profile",
    "config-editor",
    "config-review",
    "tools-stickers",
    "tools-qzone",
    "maintenance-diagnostics",
    "maintenance-debug",
    "maintenance-backup",
  ].map((name) => {
    const section = makeStubNode("SECTION");
    section.dataset.taskPage = name;
    return section;
  });

  // Ensure connectionDetailActions has a parent element for insertAfter(note, actions).
  nodeFor("#connectionDetailPanel").append(nodeFor("#connectionDetailActions"));
  // Ensure #startDebugButton starts disabled just like index.html.
  nodeFor("#startDebugButton").disabled = true;
  nodeFor("#applyPresetButton").disabled = true;
  nodeFor("#ledgerLimit").value = "50";

  if (typeof configureDom === "function") {
    configureDom({ nodes, nodeFor, presetButtons, purposeButtons, configFieldsets, taskPages });
  }

  const session = makeMemoryStorage(sessionInit);
  const local = makeMemoryStorage(localInit);
  const windowListeners = new Map();
  const replaceStateCalls = [];
  const confirmCalls = [];
  const requests = [];

  const documentStub = {
    querySelector: nodeFor,
    querySelectorAll(selector) {
      if (selector === "[data-preset]") return presetButtons;
      if (selector === "[data-task-page]") return taskPages;
      return [];
    },
    getElementById(id) {
      return nodeFor(`#${id}`);
    },
    createElement(tag) {
      return makeStubNode(tag);
    },
    createDocumentFragment() {
      return makeStubNode("FRAGMENT");
    },
    addEventListener() {},
    body: makeStubNode("BODY"),
    documentElement: makeStubNode("HTML"),
    title: "",
    activeElement: null,
  };

  const windowStub = {
    location: {
      hash,
      pathname: "/",
      search: "",
      href: `http://127.0.0.1:3210/${hash}`,
    },
    addEventListener(type, handler) {
      const list = windowListeners.get(type) || [];
      list.push(handler);
      windowListeners.set(type, list);
    },
    removeEventListener(type, handler) {
      const list = windowListeners.get(type);
      if (!list) return;
      windowListeners.set(
        type,
        list.filter((entry) => entry !== handler),
      );
    },
    matchMedia() {
      return { matches: false, addEventListener() {} };
    },
    history: {
      replaceState(stateObj, title, url) {
        replaceStateCalls.push({ stateObj, title, url: String(url ?? "") });
        if (typeof url === "string" && url.startsWith("#")) {
          windowStub.location.hash = url;
        }
      },
    },
    confirm(message) {
      confirmCalls.push(String(message));
      return Boolean(confirm(String(message)));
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
  globalThis.sessionStorage = session;
  globalThis.localStorage = local;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    const method = String(init.method ?? "GET").toUpperCase();
    requests.push({
      url: target,
      method,
      headers: init.headers ?? null,
      body: init.body ?? null,
    });
    return fetchHandler(target, { ...init, method });
  };

  await import(appModuleUrl(label));
  const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
  await tick(80);

  const fireHash = async (nextHash) => {
    if (nextHash !== undefined) windowStub.location.hash = nextHash;
    for (const handler of windowListeners.get("hashchange") ?? []) handler();
    await tick(60);
  };
  const dispatchWindowKeydown = async (event) => {
    const payload = { prevented: false, preventDefault() { this.prevented = true; }, ...event };
    for (const handler of windowListeners.get("keydown") ?? []) handler(payload);
    await tick(40);
    return payload;
  };
  const fire = async (nodeOrSelector, type, event = {}) => {
    const node = typeof nodeOrSelector === "string" ? nodes.get(nodeOrSelector) : nodeOrSelector;
    assert.ok(node, `expected node ${String(nodeOrSelector)}`);
    const handlers = node.listeners.get(type) ?? [];
    assert.ok(handlers.length > 0, `expected ${type} listener on ${node.id || node.tagName}`);
    const payload = { preventDefault() {}, target: node, ...event };
    for (const handler of handlers) await handler(payload);
    await tick(60);
  };

  return {
    nodes,
    nodeFor,
    presetButtons,
    purposeButtons,
    configFieldsets,
    taskPages,
    session,
    local,
    windowStub,
    documentStub,
    replaceStateCalls,
    confirmCalls,
    requests,
    tick,
    fireHash,
    dispatchWindowKeydown,
    fire,
  };
}

// ---------- 1. task-routes.js canonical routes, legacy aliases & CONSOLE_COMMANDS ----------

test("task-routes.js covers all 7 canonical workspaces, subtabs, detail routes, legacy aliases and CONSOLE_COMMANDS integrity", () => {
  assert.deepEqual(ROOT_KEYS, [
    "home",
    "connections",
    "activity",
    "objects",
    "config",
    "tools",
    "maintenance",
  ]);
  for (const key of ROOT_KEYS) {
    assert.ok(ROOT_TITLES[key], `ROOT_TITLES must define ${key}`);
  }
  assert.deepEqual(ROBOT_PURPOSES, ["model", "persona", "interaction", "space"]);

  const canonicalCases = [
    ["#/home", { root: "home", page: "home", params: {} }, "#/home"],
    ["#/connections", { root: "connections", page: "connections-status", params: {} }, "#/connections"],
    ["#/connections/config", { root: "connections", page: "connections-config", params: {} }, "#/connections/config"],
    [
      "#/connections/llbot-main",
      { root: "connections", page: "connections-detail", params: { connectionId: "llbot-main" } },
      "#/connections/llbot-main",
    ],
    ["#/activity", { root: "activity", page: "activity-list", params: {} }, "#/activity"],
    [
      "#/activity/rec-42",
      { root: "activity", page: "activity-detail", params: { recordId: "rec-42" } },
      "#/activity/rec-42",
    ],
    ["#/objects", { root: "objects", page: "objects-directory", params: {} }, "#/objects"],
    [
      "#/objects/person/u-1",
      { root: "objects", page: "objects-detail", params: { kind: "person", objectId: "u-1" } },
      "#/objects/person/u-1",
    ],
    [
      "#/objects/group/g-9",
      { root: "objects", page: "objects-detail", params: { kind: "group", objectId: "g-9" } },
      "#/objects/group/g-9",
    ],
    [
      "#/objects/u-legacy",
      { root: "objects", page: "objects-detail", params: { kind: "", objectId: "u-legacy" } },
      "#/objects/u-legacy",
    ],
    ["#/objects/memory", { root: "objects", page: "objects-memory", params: {} }, "#/objects/memory"],
    ["#/objects/profile", { root: "objects", page: "objects-profile", params: {} }, "#/objects/profile"],
    ["#/config/model", { root: "config", page: "config-editor", params: { purpose: "model" } }, "#/config/model"],
    ["#/config/persona", { root: "config", page: "config-editor", params: { purpose: "persona" } }, "#/config/persona"],
    ["#/config/interaction", { root: "config", page: "config-editor", params: { purpose: "interaction" } }, "#/config/interaction"],
    ["#/config/space", { root: "config", page: "config-editor", params: { purpose: "space" } }, "#/config/space"],
    ["#/config/review", { root: "config", page: "config-review", params: {} }, "#/config/review"],
    ["#/tools/stickers", { root: "tools", page: "tools-stickers", params: {} }, "#/tools/stickers"],
    ["#/tools/qzone", { root: "tools", page: "tools-qzone", params: {} }, "#/tools/qzone"],
    ["#/maintenance/diagnostics", { root: "maintenance", page: "maintenance-diagnostics", params: {} }, "#/maintenance/diagnostics"],
    ["#/maintenance/debug", { root: "maintenance", page: "maintenance-debug", params: {} }, "#/maintenance/debug"],
    ["#/maintenance/backup", { root: "maintenance", page: "maintenance-backup", params: {} }, "#/maintenance/backup"],
  ];

  const seenKeys = new Set();
  for (const [input, expectedRoute, expectedBuilt] of canonicalCases) {
    const parsed = parseRoute(input);
    assert.deepEqual(parsed, expectedRoute, `parseRoute(${input})`);
    assert.equal(buildPath(parsed), expectedBuilt, `buildPath(${input})`);
    assert.ok(PAGE_TITLES[parsed.page], `PAGE_TITLES must define ${parsed.page}`);
    const key = routeKey(parsed);
    assert.ok(!seenKeys.has(key), `duplicate routeKey ${key}`);
    seenKeys.add(key);
  }

  // Percent-encoded IDs round-trip; malformed escape sequences never throw.
  const encodedParsed = parseRoute("#/objects/person/user%3A%E6%B1%90");
  assert.deepEqual(encodedParsed, {
    root: "objects",
    page: "objects-detail",
    params: { kind: "person", objectId: "user:汐" },
  });
  assert.equal(buildPath(encodedParsed), "#/objects/person/user%3A%E6%B1%90");
  assert.equal(parseRoute("#/activity/%E0%A4%A").params.recordId, "%E0%A4%A");
  assert.equal(buildPath(parseRoute("")), "#/home");
  assert.equal(buildPath(parseRoute("#/unknown/route")), "#/home");

  // Backward compatibility for #/run*, #/robot*, #/objects*, #/maintenance*, #/config, #/tools
  const compatCases = [
    ["#/run", "#/home"],
    ["#/run/connections", "#/connections"],
    ["#/run/connections/config", "#/connections/config"],
    ["#/run/connections/napcat-1", "#/connections/napcat-1"],
    ["#/run/activity", "#/activity"],
    ["#/run/activity/rec-7", "#/activity/rec-7"],
    ["#/robot", "#/config/model"],
    ["#/robot/model", "#/config/model"],
    ["#/robot/persona", "#/config/persona"],
    ["#/robot/interaction", "#/config/interaction"],
    ["#/robot/space", "#/config/space"],
    ["#/robot/review", "#/config/review"],
    ["#/config", "#/config/model"],
    ["#/tools", "#/tools/stickers"],
    ["#/maintenance", "#/maintenance/diagnostics"],
  ];
  for (const [legacyHash, canonicalHash] of compatCases) {
    assert.equal(
      buildPath(parseRoute(legacyHash)),
      canonicalHash,
      `${legacyHash} must redirect cleanly to ${canonicalHash}`,
    );
  }

  // Legacy 9-view aliases (plus run/robot)
  const legacyNine = [
    ["overview", "#/home"],
    ["settings", "#/config/model"],
    ["diagnostics", "#/maintenance/diagnostics"],
    ["ledger", "#/activity"],
    ["identities", "#/objects"],
    ["groups", "#/objects"],
    ["memories", "#/objects/memory"],
    ["persona", "#/config/persona"],
    ["extensions", "#/config/space"],
    ["run", "#/home"],
    ["robot", "#/config/model"],
  ];
  for (const [alias, expected] of legacyNine) {
    assert.equal(LEGACY_VIEW_PATHS[alias], expected);
    assert.equal(legacyViewToPath(alias), expected);
    assert.equal(buildPath(parseRoute(`#/${alias}`)), expected);
  }
  assert.equal(legacyViewToPath("nonexistent"), "#/home");

  // SECTION_ROUTES integrity
  for (const [selector, route] of Object.entries(SECTION_ROUTES)) {
    assert.equal(routeForSection(selector), route);
    assert.equal(buildPath(parseRoute(route)), route, `SECTION_ROUTES[${selector}] must be canonical`);
    if (selector.startsWith("#")) {
      assert.ok(htmlIds.has(selector.slice(1)), `SECTION_ROUTES target ${selector} must exist in index.html`);
    }
  }
  assert.equal(routeForSection("#nonexistent"), "");

  // CONSOLE_COMMANDS metadata integrity
  assert.ok(CONSOLE_COMMANDS.length >= 15, "CONSOLE_COMMANDS must cover all primary workspaces");
  const commandIds = new Set();
  for (const cmd of CONSOLE_COMMANDS) {
    assert.ok(cmd.id && !commandIds.has(cmd.id), `duplicate or empty command id: ${cmd.id}`);
    commandIds.add(cmd.id);
    assert.ok(typeof cmd.label === "string" && cmd.label.trim(), `${cmd.id} must have a label`);
    assert.ok(typeof cmd.section === "string" && cmd.section.trim(), `${cmd.id} must have a section`);
    assert.ok(typeof cmd.keywords === "string" && cmd.keywords.trim(), `${cmd.id} must have keywords`);
    assert.equal(
      buildPath(parseRoute(cmd.route)),
      cmd.route,
      `command ${cmd.id} route ${cmd.route} must be canonical`,
    );
    if (cmd.focusSelector) {
      assert.ok(
        cmd.focusSelector.startsWith("#") && htmlIds.has(cmd.focusSelector.slice(1)),
        `command ${cmd.id} focusSelector ${cmd.focusSelector} must exist in index.html`,
      );
    }
  }
});

// ---------- 2. First-run onboarding checklist honest derivation & auto-collapse ----------

test("first-run onboarding checklist derives honest status from server state and auto-collapses when all 5 steps complete", async () => {
  let statusPayload = {
    ok: true,
    status: {
      demo: true,
      aiKeyReady: false,
      onebotConnected: false,
      qqConnected: false,
    },
  };
  let settingsPayload = {
    ok: true,
    version: 1,
    config: baseConfig({
      demo: true,
      policy: { allowedUsers: [], allowedGroups: [] },
    }),
  };
  let bridgePayload = {
    ok: true,
    available: true,
    mode: "managed",
    status: { mode: "managed", instances: [] },
    declared: { mode: "managed", instances: [] },
    modules: [],
  };

  const env = await bootHarness({
    label: "onboarding",
    hash: "#/home",
    fetchHandler: async (url) => {
      if (url === "/api/status") return jsonResponse(statusPayload);
      if (url === "/api/settings") return jsonResponse(settingsPayload);
      if (url === "/api/bridges") return jsonResponse(bridgePayload);
      if (url === "/api/runtime") return jsonResponse({ ok: true });
      return jsonResponse({ ok: true });
    },
  });

  // Incomplete state: only step 1 (auth) is complete; checklist stays expanded and honest.
  assert.equal(env.nodes.get("#onboardingSteps").children.length, 5);
  assert.equal(env.nodes.get("#onboardingProgress").textContent, "已完成 1 / 5");
  assert.equal(env.nodes.get("#onboardingBody").hidden, false);
  assert.equal(env.nodes.get("#onboardingCard").classList.contains("is-complete"), false);
  assert.equal(env.nodes.get("#onboardingToggleButton").textContent, "收起");
  assert.equal(env.nodes.get("#onboardingToggleButton").getAttribute("aria-expanded"), "true");
  const initialText = flattenText(env.nodes.get("#onboardingSteps"));
  assert.match(initialText, /已连接/);
  assert.match(initialText, /未就绪/);
  assert.match(initialText, /尚未就绪/);
  assert.match(initialText, /允许名单为空/);
  assert.match(initialText, /当前为本地演示/);
  assert.match(
    env.nodes.get("#overviewProblemBridge").textContent,
    /managed 模式没有配置 Bridge 实例/,
    "renderOverviewProblems must read nested status.instances via bridgeStatusView",
  );

  // Complete all 5 steps on server, then refresh overview + settings.
  statusPayload = {
    ok: true,
    status: {
      demo: false,
      aiKeyReady: true,
      onebotConnected: false,
      qqConnected: false,
    },
  };
  settingsPayload = {
    ok: true,
    version: 2,
    config: baseConfig({
      demo: false,
      policy: { allowedUsers: ["10001"], allowedGroups: [] },
    }),
  };
  bridgePayload = {
    ok: true,
    available: true,
    mode: "managed",
    status: {
      mode: "managed",
      instances: [
        {
          instanceId: "llbot-main",
          moduleId: "luckylillia",
          enabled: true,
          running: true,
          ready: true,
          owner: true,
        },
      ],
    },
    declared: { mode: "managed", instances: [] },
    modules: [],
  };

  await env.fire("#refreshSettingsButton", "click");
  await env.fire("#refreshOverviewButton", "click");

  assert.equal(env.nodes.get("#onboardingProgress").textContent, "已完成 5 / 5");
  assert.match(
    env.nodes.get("#overviewProblemBridge").textContent,
    /共 1 个实例，配置声明启用 1 个/,
    "renderOverviewProblems must count nested status.instances accurately",
  );
  assert.equal(env.nodes.get("#onboardingCard").classList.contains("is-complete"), true);
  assert.equal(
    env.nodes.get("#onboardingBody").hidden,
    true,
    "completed checklist must auto-collapse when user has not overridden expansion",
  );
  assert.equal(env.nodes.get("#onboardingToggleButton").textContent, "展开");
  assert.equal(env.nodes.get("#onboardingToggleButton").getAttribute("aria-expanded"), "false");

  // Manual toggle expands and collapses cleanly.
  await env.fire("#onboardingToggleButton", "click");
  assert.equal(env.nodes.get("#onboardingBody").hidden, false);
  assert.equal(env.nodes.get("#onboardingToggleButton").textContent, "收起");
  assert.equal(env.nodes.get("#onboardingToggleButton").getAttribute("aria-expanded"), "true");

  await env.fire("#onboardingToggleButton", "click");
  assert.equal(env.nodes.get("#onboardingBody").hidden, true);
  assert.equal(env.nodes.get("#onboardingToggleButton").textContent, "展开");
});

// ---------- 3. Manual token login (#tokenLoginForm) ----------

test("manual token login stores token in sessionStorage only, clears input immediately and never leaks to URL or localStorage", async () => {
  const env = await bootHarness({
    label: "manual-token-login",
    hash: "#/home",
    sessionInit: {},
    localInit: {},
    fetchHandler: async (url) => {
      if (url === "/api/status") return jsonResponse({ ok: true, status: { demo: true } });
      if (url === "/api/settings") return jsonResponse({ ok: true, version: 1, config: baseConfig() });
      return jsonResponse({ ok: true });
    },
  });

  // Boot without token shows auth notice and performs zero authenticated requests.
  assert.equal(env.nodes.get("#authNotice").hidden, false);
  assert.equal(env.requests.length, 0);

  // Empty submit does nothing.
  env.nodes.get("#tokenManualInput").value = "   ";
  await env.fire("#tokenLoginForm", "submit");
  assert.equal(env.requests.length, 0);
  assert.equal(env.session.map.has("clotho.console.token"), false);

  // Valid manual token submission.
  const secretToken = "manual-console-secret-987654";
  env.nodes.get("#tokenManualInput").value = secretToken;
  await env.fire("#tokenLoginForm", "submit");

  assert.equal(
    env.nodes.get("#tokenManualInput").value,
    "",
    "token input must be cleared immediately on submit",
  );
  assert.equal(env.session.map.get("clotho.console.token"), secretToken);
  assert.equal(env.session.map.has("xiaoyu.console.token"), false);
  assert.equal(env.local.writes.length, 0, "token must never be written to localStorage");
  assert.ok(
    !env.windowStub.location.hash.includes(secretToken),
    "token must never leak into location.hash",
  );
  assert.ok(
    !env.windowStub.location.search.includes(secretToken),
    "token must never leak into location.search",
  );
  assert.ok(
    env.replaceStateCalls.every((entry) => !entry.url.includes(secretToken)),
    "token must never leak into history.replaceState",
  );
  assert.equal(env.nodes.get("#authNotice").hidden, true);
  const statusReq = env.requests.find((entry) => entry.url === "/api/status");
  assert.ok(statusReq, "successful manual login must boot /api/status");
  assert.equal(statusReq.headers?.Authorization, `Bearer ${secretToken}`);
});

// ---------- 4. POST /api/pause works while a temporary debug session is active ----------

test("global pause uses POST /api/pause with expectedVersion even when a debug session locks normal settings", async () => {
  let version = 5;
  let paused = false;
  let pauseConflictOnce = false;

  const env = await bootHarness({
    label: "pause-during-debug",
    hash: "#/maintenance/debug",
    fetchHandler: async (url, init) => {
      if (url === "/api/status") {
        return jsonResponse({ ok: true, status: { paused, demo: false } });
      }
      if (url === "/api/settings" && init.method === "GET") {
        return jsonResponse({
          ok: true,
          version,
          config: baseConfig({ policy: { paused } }),
        });
      }
      if (url === "/api/debug/status") {
        return jsonResponse({
          ok: true,
          available: true,
          session: { id: "dbg-active", scope: "ai.model" },
          version: 3,
        });
      }
      if (url === "/api/pause" && init.method === "POST") {
        const body = JSON.parse(init.body);
        if (pauseConflictOnce) {
          pauseConflictOnce = false;
          version = 7;
          return jsonResponse({ ok: false, code: "VERSION_CONFLICT", message: "版本冲突" }, 409);
        }
        assert.equal(body.expectedVersion, version);
        paused = Boolean(body.paused);
        version += 1;
        return jsonResponse({ ok: true, paused, version });
      }
      return jsonResponse({ ok: true });
    },
  });

  // Active debug session locks ordinary settings and shows the global debug banner.
  assert.equal(env.nodes.get("#saveConfigButton").disabled, true);
  assert.equal(env.nodes.get("#globalDebugBanner").hidden, false);

  // Toggle global pause while debug session is active: must call POST /api/pause, NOT PATCH /api/settings.
  env.nodes.get("#pauseToggle").checked = true;
  await env.fire("#pauseToggle", "change");

  const pausePosts = () =>
    env.requests.filter((entry) => entry.url === "/api/pause" && entry.method === "POST");
  const settingsPatches = () =>
    env.requests.filter((entry) => entry.url === "/api/settings" && entry.method === "PATCH");

  assert.equal(pausePosts().length, 1);
  assert.deepEqual(JSON.parse(pausePosts()[0].body), { paused: true, expectedVersion: 5 });
  assert.equal(settingsPatches().length, 0, "global pause must not call PATCH /api/settings");
  assert.equal(env.nodes.get("#policyPaused").checked, true);

  // Mobile pause button resumes via POST /api/pause with the updated version.
  await env.fire("#mobilePauseButton", "click");
  assert.equal(pausePosts().length, 2);
  assert.deepEqual(JSON.parse(pausePosts()[1].body), { paused: false, expectedVersion: 6 });

  // 409 conflict reverts checkbox and refreshes latest settings version.
  pauseConflictOnce = true;
  env.nodes.get("#pauseToggle").checked = true;
  await env.fire("#pauseToggle", "change");
  assert.equal(env.nodes.get("#pauseToggle").checked, false);
  // Retrying now uses refreshed version 7.
  env.nodes.get("#pauseToggle").checked = true;
  await env.fire("#pauseToggle", "change");
  assert.deepEqual(JSON.parse(pausePosts().at(-1).body), { paused: true, expectedVersion: 7 });
});

// ---------- 5. #applyPresetButton enables on preset preview and disables when debug-locked ----------

test("#applyPresetButton enables when presetDraft has entries and stays disabled while debug-locked", async () => {
  let debugSession = null;
  const env = await bootHarness({
    label: "preset-apply-button",
    hash: "#/config/interaction",
    fetchHandler: async (url) => {
      if (url === "/api/settings") {
        return jsonResponse({
          ok: true,
          version: 2,
          config: baseConfig({ policy: { cooldownMs: 1000 } }),
          presets: {
            quiet: { policy: { cooldownMs: 8000 } },
            balanced: { policy: { cooldownMs: 3000 } },
          },
        });
      }
      if (url === "/api/debug/status") {
        return jsonResponse({
          ok: true,
          available: true,
          session: debugSession,
          version: debugSession ? 1 : null,
        });
      }
      return jsonResponse({ ok: true });
    },
  });

  // Disabled before any preset is previewed.
  assert.equal(env.nodes.get("#applyPresetButton").disabled, true);

  // Clicking quiet preset enables #applyPresetButton and shows preview without saving.
  const quietButton = env.presetButtons.find((btn) => btn.dataset.preset === "quiet");
  await env.fire(quietButton, "click");
  assert.equal(env.nodes.get("#applyPresetButton").disabled, false);
  assert.match(env.nodes.get("#presetPreview").textContent, /安静/);
  assert.match(env.nodes.get("#presetPreview").textContent, /8000/);

  // Applying fills the form into memory draft without sending PATCH /api/settings.
  await env.fire("#applyPresetButton", "click");
  assert.equal(env.nodes.get("#policyCooldownMs").value, "8000");
  assert.equal(env.nodes.get("#draftActionBar").hidden, false);
  assert.equal(
    env.requests.filter((entry) => entry.url === "/api/settings" && entry.method === "PATCH")
      .length,
    0,
  );

  // Active debug lock disables #applyPresetButton even though presetDraft still has entries.
  debugSession = { id: "dbg-lock", scope: "policy" };
  await env.fireHash("#/maintenance/debug");
  assert.equal(env.nodes.get("#applyPresetButton").disabled, true);

  // Once debug session ends, #applyPresetButton becomes enabled again.
  debugSession = null;
  await env.fireHash("#/maintenance/debug");
  assert.equal(env.nodes.get("#applyPresetButton").disabled, false);
});

// ---------- 6. Bridge switch uses saved expectedAccountId & renderConnectionDetail formatting ----------

test("bridge switch sends saved expectedAccountId (not unsaved form draft) and renders readable capabilities and owner", async () => {
  const bridgePayload = {
    ok: true,
    available: true,
    mode: "managed",
    status: {
      mode: "managed",
      instances: [
        {
          instanceId: "llbot-main",
          moduleId: "luckylillia",
          label: "LLBot",
          enabled: true,
          running: true,
          ready: true,
          owner: true,
          state: "ready",
          transportConnected: true,
          account: {
            verified: true,
            verification: "verified",
            expectedId: "10001",
            observedId: "10001",
          },
          capabilities: {
            text: {
              support: "supported",
              label: "文本",
              evidence: { backendVersion: "1.2.3", verification: "verified" },
            },
            qzone: {
              support: "unsupported",
              label: "QQ 空间",
              reason: "仅 NapCat 支持",
              evidence: { backendVersion: "1.2.3", verification: "verified" },
            },
          },
        },
        {
          instanceId: "napcat-standby",
          moduleId: "napcat",
          label: "NapCat",
          enabled: false,
          running: false,
          ready: false,
          owner: false,
          state: "stopped",
          transportConnected: false,
        },
      ],
    },
    declared: {
      mode: "managed",
      instances: [
        { instanceId: "llbot-main", moduleId: "luckylillia", enabled: true },
        { instanceId: "napcat-standby", moduleId: "napcat", enabled: false },
      ],
    },
    modules: [],
  };

  const env = await bootHarness({
    label: "bridge-switch-and-detail",
    hash: "#/connections/llbot-main",
    fetchHandler: async (url, init) => {
      if (url === "/api/settings") {
        return jsonResponse({
          ok: true,
          version: 4,
          config: baseConfig({
            bridges: {
              mode: "managed",
              qzoneInstanceId: "",
              instances: [
                {
                  instanceId: "llbot-main",
                  moduleId: "luckylillia",
                  enabled: true,
                  namespace: "default",
                  transport: { mode: "forward-ws", url: "ws://127.0.0.1:3001", hasToken: true },
                  accountBinding: { botAccountId: "10001" },
                  verification: {
                    required: true,
                    mode: "readonly",
                    expectedAccountId: "10001",
                  },
                },
              ],
            },
          }),
        });
      }
      if (url === "/api/bridges") return jsonResponse(bridgePayload);
      if (url === "/api/bridges/instances/llbot-main/switch" && init.method === "POST") {
        return jsonResponse({
          ok: true,
          result: { status: "already-owner", instanceId: "llbot-main" },
        });
      }
      return jsonResponse({ ok: true });
    },
  });

  // Verify readable capabilities and owner text (no [object Object], no raw "true"/"false").
  const detailText = flattenText(env.nodes.get("#connectionDetailBody"));
  assert.match(detailText, /本实例持有/);
  assert.match(detailText, /文本：声明支持/);
  assert.match(detailText, /1\.2\.3 · verified/);
  assert.match(detailText, /QQ 空间：明确不支持（仅 NapCat 支持）/);
  assert.ok(!detailText.includes("[object Object]"), `unexpected [object Object] in: ${detailText}`);
  assert.ok(
    !/当前 owner\s*(true|false)\b/.test(detailText),
    `owner must not render raw boolean in: ${detailText}`,
  );

  // Verify non-owner instance renders readable owner label too.
  await env.fireHash("#/connections/napcat-standby");
  const standbyText = flattenText(env.nodes.get("#connectionDetailBody"));
  assert.match(standbyText, /非当前持有者/);
  assert.ok(!/当前 owner\s*false\b/.test(standbyText));

  // Mutate the unsaved Bridge form draft expectedAccountId to "99999" without saving.
  await env.fireHash("#/connections/llbot-main");
  const expectedInput = env.nodes
    .get("#bridgeInstances")
    .querySelector('[data-bridge-field="expectedAccountId"]');
  assert.ok(expectedInput, "bridge editor must render expectedAccountId input");
  assert.equal(expectedInput.value, "10001");
  expectedInput.value = "99999";

  // Trigger switch action: must send saved "10001", NEVER unsaved "99999".
  const switchButton = env.nodes
    .get("#connectionDetailActions")
    .querySelector('[data-connection-action="switch"]');
  assert.ok(switchButton, "connection detail must render switch button");
  assert.equal(switchButton.disabled, false);
  await env.fire(switchButton, "click");

  const switchReq = env.requests.find(
    (entry) =>
      entry.url === "/api/bridges/instances/llbot-main/switch" && entry.method === "POST",
  );
  assert.ok(switchReq, "switch click must POST /api/bridges/instances/:id/switch");
  assert.deepEqual(
    JSON.parse(switchReq.body),
    { expectedAccountId: "10001" },
    "switch must send saved expectedAccountId, not unsaved draft 99999",
  );
});

// ---------- 7. #backupUploadFiles change previews ONLY; upload requires #uploadBackupButton ----------

test("#backupUploadFiles change previews selection only and does not upload until #uploadBackupButton is clicked", async (t) => {
  const originalFileReader = globalThis.FileReader;
  class StubFileReader {
    readAsDataURL() {
      this.result = "data:application/octet-stream;base64,eyJvayI6dHJ1ZX0=";
      this.onload?.();
    }
  }
  globalThis.FileReader = StubFileReader;
  t.after(() => {
    globalThis.FileReader = originalFileReader;
  });

  const env = await bootHarness({
    label: "backup-upload-preview",
    hash: "#/maintenance/backup",
    fetchHandler: async (url, init) => {
      if (url === "/api/backup/uploads" && init.method === "POST") {
        return jsonResponse({ ok: true, resourceId: "res-42" });
      }
      return jsonResponse({ ok: true });
    },
  });

  const uploadPosts = () =>
    env.requests.filter(
      (entry) => entry.url === "/api/backup/uploads" && entry.method === "POST",
    );

  // 1) Normal directory selection on change: preview only, ZERO upload requests.
  env.nodes.get("#backupUploadFiles").files = [
    { name: "manifest.json", webkitRelativePath: "snap-1/manifest.json", size: 2048 },
    { name: "db.sqlite", webkitRelativePath: "snap-1/db.sqlite", size: 4096 },
  ];
  await env.fire("#backupUploadFiles", "change");
  assert.equal(uploadPosts().length, 0, "file input change must never auto-upload");
  assert.match(env.nodes.get("#backupUploadNote").textContent, /已选择 2 个文件/);
  assert.match(env.nodes.get("#backupUploadNote").textContent, /尚未上传/);
  assert.equal(env.nodes.get("#backupUploadError").hidden, true);

  // 2) Oversized directory selection on change: preview warning + inline error, ZERO upload requests.
  env.nodes.get("#backupUploadFiles").files = [
    { name: "huge.bin", webkitRelativePath: "snap-big/huge.bin", size: 70 * 1024 * 1024 },
  ];
  await env.fire("#backupUploadFiles", "change");
  assert.equal(uploadPosts().length, 0, "oversized selection must not auto-upload");
  assert.equal(env.nodes.get("#backupUploadError").hidden, false);
  assert.match(env.nodes.get("#backupUploadError").textContent, /64 MiB/);

  // 3) Explicit click on #uploadBackupButton with valid files triggers POST /api/backup/uploads once.
  env.nodes.get("#backupUploadFiles").files = [
    { name: "manifest.json", webkitRelativePath: "snap-1/manifest.json", size: 2048 },
  ];
  await env.fire("#backupUploadFiles", "change");
  assert.equal(uploadPosts().length, 0);

  await env.fire("#uploadBackupButton", "click");
  assert.equal(uploadPosts().length, 1, "clicking #uploadBackupButton must upload once");
  assert.equal(env.nodes.get("#backupResourceId").value, "res-42");
  assert.match(env.nodes.get("#backupUploadNote").textContent, /res-42/);
});

// ---------- 8. #startDebugButton stays disabled when #debugConfirmed is unchecked ----------

test("#startDebugButton remains disabled when #debugConfirmed is unchecked even after renderDebugStatus()", async () => {
  let debugPayload = { ok: true, available: true, session: null };
  const env = await bootHarness({
    label: "debug-confirm-gate",
    hash: "#/maintenance/debug",
    fetchHandler: async (url) => {
      if (url === "/api/debug/status") return jsonResponse(debugPayload);
      return jsonResponse({ ok: true });
    },
  });

  // After initial loadDebugStatus() -> renderDebugStatus() with unchecked box: MUST stay disabled.
  assert.equal(env.nodes.get("#debugConfirmed").checked, false);
  assert.equal(
    env.nodes.get("#startDebugButton").disabled,
    true,
    "renderDebugStatus() must keep #startDebugButton disabled when #debugConfirmed is unchecked",
  );

  // Re-entering the debug route triggers another loadDebugStatus() -> renderDebugStatus().
  await env.fireHash("#/maintenance/diagnostics");
  await env.fireHash("#/maintenance/debug");
  assert.equal(env.nodes.get("#startDebugButton").disabled, true);

  // Checking #debugConfirmed enables #startDebugButton when no session is active.
  env.nodes.get("#debugConfirmed").checked = true;
  await env.fire("#debugConfirmed", "change");
  assert.equal(env.nodes.get("#startDebugButton").disabled, false);

  // Unchecking disables it again, and a subsequent renderDebugStatus() keeps it disabled.
  env.nodes.get("#debugConfirmed").checked = false;
  await env.fire("#debugConfirmed", "change");
  assert.equal(env.nodes.get("#startDebugButton").disabled, true);
  await env.fireHash("#/maintenance/diagnostics");
  await env.fireHash("#/maintenance/debug");
  assert.equal(env.nodes.get("#startDebugButton").disabled, true);

  // Even when checked, an active session reported by renderDebugStatus() disables #startDebugButton.
  env.nodes.get("#debugConfirmed").checked = true;
  await env.fire("#debugConfirmed", "change");
  assert.equal(env.nodes.get("#startDebugButton").disabled, false);
  debugPayload = {
    ok: true,
    available: true,
    session: { id: "dbg-9", scope: "ai.model" },
    version: 3,
  };
  await env.fireHash("#/maintenance/diagnostics");
  await env.fireHash("#/maintenance/debug");
  assert.equal(env.nodes.get("#startDebugButton").disabled, true);
  assert.equal(env.nodes.get("#stopDebugButton").disabled, false);
  assert.equal(env.nodes.get("#updateDebugButton").disabled, false);
});

// ---------- 9a. Sticky draft bar, #reviewSummaryText, #settingsAdvanced scoping & 409 secret conflict ----------

test("draft action bar, #reviewSummaryText, #settingsAdvanced scoping and 409 write-only secret conflict resolution work end-to-end", async () => {
  let serverVersion = 3;
  let serverConfig = baseConfig({
    ai: { model: "deepseek-flash" },
  });
  let conflictNextPatch = false;

  const env = await bootHarness({
    label: "draft-review-conflict-advanced",
    hash: "#/config/model",
    fetchHandler: async (url, init) => {
      if (url === "/api/settings" && init.method === "GET") {
        return jsonResponse({ ok: true, version: serverVersion, config: serverConfig });
      }
      if (url === "/api/settings" && init.method === "PATCH") {
        if (conflictNextPatch) {
          conflictNextPatch = false;
          serverVersion = 4;
          serverConfig = baseConfig({ ai: { model: "server-other-model" } });
          return jsonResponse({ ok: false, code: "VERSION_CONFLICT", message: "配置版本冲突" }, 409);
        }
        const body = JSON.parse(init.body);
        assert.equal(body.expectedVersion, serverVersion);
        serverVersion += 1;
        return jsonResponse({ ok: true, version: serverVersion, config: serverConfig });
      }
      return jsonResponse({ ok: true });
    },
  });

  // #settingsAdvanced visibility scoping across config tabs, connections-config and review.
  assert.equal(env.nodes.get("#settingsAdvanced").hidden, true, "hidden on config/model");
  await env.fireHash("#/config/persona");
  assert.equal(env.nodes.get("#settingsAdvanced").hidden, true, "hidden on config/persona");
  await env.fireHash("#/config/interaction");
  assert.equal(env.nodes.get("#settingsAdvanced").hidden, true, "hidden on config/interaction");
  await env.fireHash("#/connections/config");
  assert.equal(env.nodes.get("#settingsAdvanced").hidden, true, "hidden on connections/config");
  await env.fireHash("#/config/space");
  assert.equal(env.nodes.get("#settingsAdvanced").hidden, false, "visible on config/space");
  await env.fireHash("#/config/review");
  assert.equal(env.nodes.get("#settingsAdvanced").hidden, false, "visible on config/review");

  // Clean state: sticky draft bar hidden; #reviewSummaryText dynamically shows no pending changes.
  assert.equal(env.nodes.get("#draftActionBar").hidden, true);
  assert.equal(env.nodes.get("#topbarDraftButton").hidden, true);
  assert.match(env.nodes.get("#reviewSummaryText").textContent, /完全一致，没有待保存变更/);

  // Edit a field + write-only secret in config/model -> draft bar & review summary update dynamically.
  await env.fireHash("#/config/model");
  env.nodes.get("#aiModel").value = "draft-model-v2";
  env.nodes.get("#aiApiKey").value = "sk-super-secret-draft-value";
  await env.fire("#configForm", "input");

  assert.equal(env.nodes.get("#draftActionBar").hidden, false);
  assert.equal(env.nodes.get("#topbarDraftButton").hidden, false);
  assert.match(env.nodes.get("#draftBarText").textContent, /2 项未保存配置变更/);
  assert.match(env.nodes.get("#draftBarText").textContent, /基础与模型/);
  assert.match(env.nodes.get("#reviewSummaryText").textContent, /共 2 项待保存变更/);

  // Clicking review button navigates to #/config/review and shows return button.
  await env.fire("#draftBarReviewButton", "click");
  await env.fireHash();
  assert.equal(env.windowStub.location.hash, "#/config/review");
  assert.equal(env.nodes.get("#reviewReturnButton").hidden, false);
  const diffText = flattenText(env.nodes.get("#reviewDiff"));
  assert.ok(
    !diffText.includes("sk-super-secret-draft-value"),
    "review diff must never display write-only secret in plain text",
  );
  assert.match(diffText, /将写入新的秘密值（不回显）/);

  // Trigger 409 conflict with both non-secret and write-only secret edited.
  conflictNextPatch = true;
  await env.fire("#configForm", "submit");
  await env.tick(80);

  assert.equal(env.nodes.get("#reviewConflictPanel").hidden, false);
  assert.match(env.nodes.get("#reviewSummaryText").textContent, /409 冲突/);
  assert.match(env.nodes.get("#draftBarText").textContent, /保存冲突（409）/);
  const conflictText = flattenText(env.nodes.get("#reviewConflictList"));
  assert.ok(
    !conflictText.includes("sk-super-secret-draft-value"),
    "409 conflict panel must never echo write-only secret in plain text",
  );
  assert.match(conflictText, /确认写入新秘密/);
  assert.match(conflictText, /不修改秘密/);
  assert.equal(
    env.nodes.get("#reviewConflictApplyButton").disabled,
    true,
    "apply conflict choices must stay disabled until every conflicting field is resolved",
  );

  // Choose "mine" for ai.model and "theirs" ("不修改秘密") for ai.apiKey.
  const modelMine = env.nodes
    .get("#reviewConflictList")
    .querySelectorAll('[data-conflict-path="ai.model"]')
    .find((radio) => radio.value === "mine");
  assert.ok(modelMine, "conflict table must render radio for ai.model");
  modelMine.checked = true;
  await env.fire(modelMine, "change");
  // Still one unresolved secret conflict -> button remains disabled.
  assert.equal(env.nodes.get("#reviewConflictApplyButton").disabled, true);

  const secretTheirs = env.nodes
    .get("#reviewConflictList")
    .querySelectorAll('[data-conflict-path="ai.apiKey"]')
    .find((radio) => radio.value === "theirs");
  assert.ok(secretTheirs, "conflict table must render radio for ai.apiKey");
  secretTheirs.checked = true;
  await env.fire(secretTheirs, "change");
  assert.equal(env.nodes.get("#reviewConflictApplyButton").disabled, false);

  // Applying choices clears the write-only secret input and hides the conflict panel.
  await env.fire("#reviewConflictApplyButton", "click");
  assert.equal(env.nodes.get("#reviewConflictPanel").hidden, true);
  assert.equal(env.nodes.get("#aiApiKey").value, "", "choosing 不修改秘密 must clear secret input");
  assert.equal(env.nodes.get("#aiModel").value, "draft-model-v2");

  // Discard draft via sticky draft bar restores baseline and hides bar.
  await env.fire("#draftBarDiscardButton", "click");
  assert.equal(env.nodes.get("#draftActionBar").hidden, true);
  assert.equal(env.nodes.get("#aiModel").value, "server-other-model");
  assert.match(env.nodes.get("#reviewSummaryText").textContent, /完全一致，没有待保存变更/);
});

// ---------- 9b. #ledgerDirtyBadge + #activityClearScopeButton ----------

test("#ledgerDirtyBadge tracks unapplied filter edits and #activityClearScopeButton clears filters and re-queries", async () => {
  const ledgerUrls = [];
  const env = await bootHarness({
    label: "ledger-dirty-clear-scope",
    hash: "#/activity",
    fetchHandler: async (url) => {
      if (url.startsWith("/api/ledger?")) {
        ledgerUrls.push(url);
        return jsonResponse({ ok: true, items: [], nextCursor: null });
      }
      return jsonResponse({ ok: true });
    },
  });

  // Initial load on #/activity: applied == form -> dirty badge hidden.
  assert.equal(ledgerUrls.length, 1);
  assert.equal(env.nodes.get("#ledgerDirtyBadge").hidden, true);
  assert.equal(env.nodes.get("#activityClearScopeButton").hidden, true);

  // Editing filter without submitting reveals #ledgerDirtyBadge.
  env.nodes.get("#ledgerRouteId").value = "route-42";
  await env.fire("#ledgerForm", "input");
  assert.equal(env.nodes.get("#ledgerDirtyBadge").hidden, false);

  // Submitting applies the filter, hides dirty badge, and reveals clear-scope button.
  await env.fire("#ledgerForm", "submit");
  assert.equal(ledgerUrls.length, 2);
  assert.match(ledgerUrls.at(-1), /routeId=route-42/);
  assert.equal(env.nodes.get("#ledgerDirtyBadge").hidden, true);
  assert.equal(env.nodes.get("#activityClearScopeButton").hidden, false);

  // Clicking #activityClearScopeButton clears inputs and re-queries unfiltered.
  await env.fire("#activityClearScopeButton", "click");
  assert.equal(env.nodes.get("#ledgerRouteId").value, "");
  assert.equal(env.nodes.get("#ledgerUserId").value, "");
  assert.equal(env.nodes.get("#ledgerDirtyBadge").hidden, true);
  assert.equal(ledgerUrls.length, 3);
  assert.ok(!ledgerUrls.at(-1).includes("routeId="), ledgerUrls.at(-1));
});

// ---------- 9c. Stickers auto-load on #/tools/stickers ----------

test("navigating to #/tools/stickers automatically loads /api/stickers and renders count", async () => {
  const env = await bootHarness({
    label: "stickers-autoload",
    hash: "#/home",
    fetchHandler: async (url) => {
      if (url === "/api/stickers") {
        return jsonResponse({
          ok: true,
          count: 2,
          maxItems: 500,
          enabled: true,
          autoCollect: true,
          items: [
            { id: "stk-1", summary: "开心猫猫", tags: ["可爱"], category: "cute" },
            { id: "stk-2", summary: "喝茶围观", tags: ["有趣"], category: "interesting" },
          ],
        });
      }
      return jsonResponse({ ok: true });
    },
  });

  assert.equal(
    env.requests.filter((entry) => entry.url === "/api/stickers").length,
    0,
    "home route must not eagerly load stickers",
  );

  await env.fireHash("#/tools/stickers");
  assert.equal(
    env.requests.filter((entry) => entry.url === "/api/stickers").length,
    1,
    "entering #/tools/stickers must automatically fetch /api/stickers",
  );
  assert.match(env.nodes.get("#stickerCount").textContent, /2/);
  const gridText = flattenText(env.nodes.get("#stickerGrid"));
  assert.match(gridText, /开心猫猫/);
  assert.match(gridText, /喝茶围观/);
});

// ---------- 9d. Objects -> Profile context hint (fills subject only, NEVER expectedRev) ----------

test("objects to profile context hint fills subjectKey only and never auto-fills expectedRev or auto-reads", async () => {
  const env = await bootHarness({
    label: "objects-profile-hint",
    hash: "#/objects/person/object-1",
    fetchHandler: async (url) => {
      if (url.startsWith("/api/console/objects/object-1/contexts")) {
        return jsonResponse({
          ok: true,
          items: [
            {
              contextId: "ctx-1",
              kind: "private",
              displayLabel: "与测试对象的私聊",
              routeId: "route-1",
              userId: "42",
              scopeKey: "scope-42",
            },
          ],
          nextCursor: null,
        });
      }
      if (url.startsWith("/api/console/objects?")) {
        return jsonResponse({ ok: true, items: [], nextCursor: null });
      }
      return jsonResponse({ ok: true });
    },
  });

  // Select the explicit context, then jump to Profile.
  const ctxButton = env.nodes.get("#contextList").children[0];
  assert.ok(ctxButton, "context list must render the returned context");
  await env.fire(ctxButton, "click");
  assert.equal(env.nodes.get("#openContextProfileButton").disabled, false);

  await env.fire("#openContextProfileButton", "click");
  await env.fireHash();
  assert.equal(env.windowStub.location.hash, "#/objects/profile");
  assert.equal(env.nodes.get("#profileContextHintBar").hidden, false);
  assert.match(env.nodes.get("#profileContextHint").textContent, /user:42/);
  assert.match(env.nodes.get("#profileContextHint").textContent, /不自动填写 expectedRev/);
  assert.equal(env.nodes.get("#profileSubjectKey").value, "", "navigating alone must not overwrite input");
  assert.equal(env.nodes.get("#profileExpectedRev").value, "");

  // Clicking "填入此主体键" fills ONLY #profileSubjectKey; does NOT auto-read or fill expectedRev.
  await env.fire("#profileFillSubjectButton", "click");
  assert.equal(env.nodes.get("#profileSubjectKey").value, "user:42");
  assert.equal(
    env.nodes.get("#profileExpectedRev").value,
    "",
    "expectedRev must NEVER be auto-filled",
  );
  assert.equal(
    env.requests.filter((entry) => entry.url.startsWith("/api/console/profiles")).length,
    0,
    "filling subject hint must not auto-fetch profile",
  );
});

// ---------- 9e. Ctrl+K Command Palette filtering & keyboard navigation ----------

test("Ctrl+K command palette opens, filters commands and config fields, navigates on Enter, and closes on Escape", async () => {
  const env = await bootHarness({
    label: "command-palette",
    hash: "#/home",
    fetchHandler: async () => jsonResponse({ ok: true }),
  });

  // Open via Ctrl+K.
  const openEvent = await env.dispatchWindowKeydown({ ctrlKey: true, key: "k" });
  assert.equal(openEvent.prevented, true);
  assert.equal(env.nodes.get("#commandPaletteDialog").open, true);
  assert.equal(
    env.nodes.get("#commandPaletteList").children.length,
    CONSOLE_COMMANDS.length,
    "empty query must list all CONSOLE_COMMANDS",
  );

  // Filter by keyword "备份" and press Enter -> navigates to #/maintenance/backup.
  env.nodes.get("#commandPaletteInput").value = "备份";
  await env.fire("#commandPaletteInput", "input");
  const backupMatches = env.nodes.get("#commandPaletteList").children;
  assert.ok(backupMatches.length >= 1);
  assert.match(flattenText(backupMatches[0]), /备份/);

  await env.fire("#commandPaletteInput", "keydown", { key: "Enter" });
  await env.fireHash();
  assert.equal(env.nodes.get("#commandPaletteDialog").open, false);
  assert.equal(env.windowStub.location.hash, "#/maintenance/backup");

  // Re-open via trigger button, search a technical config key ("ai.model"), navigate via Enter.
  await env.fire("#commandPaletteTrigger", "click");
  assert.equal(env.nodes.get("#commandPaletteDialog").open, true);
  env.nodes.get("#commandPaletteInput").value = "ai.model";
  await env.fire("#commandPaletteInput", "input");
  const modelMatches = env.nodes.get("#commandPaletteList").children;
  assert.ok(modelMatches.length >= 1);
  assert.match(flattenText(modelMatches[0]), /ai\.model|模型/);

  await env.fire("#commandPaletteInput", "keydown", { key: "Enter" });
  await env.fireHash();
  assert.equal(env.windowStub.location.hash, "#/config/model");

  // Open and close with Escape.
  await env.dispatchWindowKeydown({ metaKey: true, key: "k" });
  assert.equal(env.nodes.get("#commandPaletteDialog").open, true);
  await env.dispatchWindowKeydown({ key: "Escape" });
  assert.equal(env.nodes.get("#commandPaletteDialog").open, false);
});
