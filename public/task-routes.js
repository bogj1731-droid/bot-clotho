// 任务架构的纯路由表：不碰 DOM，便于单独校验，也让 app.js 只有一个 hash 解析来源。
// 允许的 hash 只包含非秘密的路由标识：实例 id、对象 id、记录 id、用途名、维护任务名。

export const ROOT_TITLES = {
  run: "运行",
  objects: "会话与对象",
  robot: "机器人",
  maintenance: "维护",
};

export const PAGE_TITLES = {
  run: "运行 · 当前情况",
  "run-connections": "运行 · 连接",
  "run-connection-config": "运行 · 连接配置",
  "run-connection-detail": "运行 · 连接实例详情",
  "run-activity": "运行 · 活动",
  "run-activity-detail": "运行 · 活动详情",
  "objects-directory": "会话与对象 · 目录",
  "objects-detail": "会话与对象 · 对象详情",
  "objects-memory": "会话与对象 · 会话记忆",
  "robot-directory": "机器人 · 用途目录",
  "robot-editor": "机器人 · 用途编辑",
  "robot-review": "机器人 · 核对并保存",
  "maintenance-directory": "维护 · 任务目录",
  "maintenance-diagnostics": "维护 · 排查问题",
  "maintenance-debug": "维护 · 临时调试",
  "maintenance-backup": "维护 · 数据保护",
};

export const ROBOT_PURPOSES = ["persona", "model", "interaction", "space"];

const DEFAULT_ROUTE = { root: "run", page: "run", params: {} };

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function parseRoute(raw) {
  const input = typeof raw === "string" ? raw : "";
  let path = input.trim();
  if (path.startsWith("#")) path = path.slice(1);
  if (path.startsWith("/")) path = path.slice(1);
  const segments = path.split("/").filter(Boolean).map(safeDecode);
  if (segments.length === 0) return { ...DEFAULT_ROUTE, params: {} };

  const [root, ...rest] = segments;
  if (root === "run") return parseRun(rest);
  if (root === "objects") return parseObjects(rest);
  if (root === "robot") return parseRobot(rest);
  if (root === "maintenance") return parseMaintenance(rest);
  return { ...DEFAULT_ROUTE, params: {} };
}

function parseRun(rest) {
  if (rest.length === 0) return { root: "run", page: "run", params: {} };
  if (rest[0] === "connections") {
    if (rest.length === 1) return { root: "run", page: "run-connections", params: {} };
    if (rest[1] === "config" && rest.length === 2) {
      return { root: "run", page: "run-connection-config", params: {} };
    }
    if (rest.length === 2) {
      return { root: "run", page: "run-connection-detail", params: { connectionId: rest[1] } };
    }
  }
  if (rest[0] === "activity") {
    if (rest.length === 1) return { root: "run", page: "run-activity", params: {} };
    if (rest.length === 2) {
      return { root: "run", page: "run-activity-detail", params: { recordId: rest[1] } };
    }
  }
  return { root: "run", page: "run", params: {} };
}

function parseObjects(rest) {
  if (rest.length === 0) return { root: "objects", page: "objects-directory", params: {} };
  if (rest.length === 1 && rest[0] === "memory") {
    return { root: "objects", page: "objects-memory", params: {} };
  }
  if (rest.length === 2 && (rest[0] === "person" || rest[0] === "group")) {
    return {
      root: "objects",
      page: "objects-detail",
      params: { kind: rest[0], objectId: rest[1] },
    };
  }
  if (rest.length === 1) {
    return { root: "objects", page: "objects-detail", params: { kind: "", objectId: rest[0] } };
  }
  return { root: "objects", page: "objects-directory", params: {} };
}

function parseRobot(rest) {
  if (rest.length === 0) return { root: "robot", page: "robot-directory", params: {} };
  if (rest[0] === "review" && rest.length === 1) {
    return { root: "robot", page: "robot-review", params: {} };
  }
  if (rest.length === 1 && ROBOT_PURPOSES.includes(rest[0])) {
    return { root: "robot", page: "robot-editor", params: { purpose: rest[0] } };
  }
  return { root: "robot", page: "robot-directory", params: {} };
}

function parseMaintenance(rest) {
  if (rest.length === 0) {
    return { root: "maintenance", page: "maintenance-directory", params: {} };
  }
  const pages = {
    diagnostics: "maintenance-diagnostics",
    debug: "maintenance-debug",
    backup: "maintenance-backup",
  };
  if (rest.length === 1 && pages[rest[0]]) {
    return { root: "maintenance", page: pages[rest[0]], params: {} };
  }
  return { root: "maintenance", page: "maintenance-directory", params: {} };
}

function encoded(segment) {
  return encodeURIComponent(segment);
}

export function buildPath(route) {
  const root = route && ROOT_TITLES[route.root] ? route.root : "run";
  const page = route && typeof route.page === "string" ? route.page : "run";
  const params = (route && route.params) || {};

  if (root === "run") {
    if (page === "run-connections") return "#/run/connections";
    if (page === "run-connection-config") return "#/run/connections/config";
    if (page === "run-connection-detail") {
      return `#/run/connections/${encoded(String(params.connectionId ?? ""))}`;
    }
    if (page === "run-activity") return "#/run/activity";
    if (page === "run-activity-detail") {
      return `#/run/activity/${encoded(String(params.recordId ?? ""))}`;
    }
    return "#/run";
  }
  if (root === "objects") {
    if (page === "objects-memory") return "#/objects/memory";
    if (page === "objects-detail") {
      const id = encoded(String(params.objectId ?? ""));
      const kind = params.kind === "group" ? "group" : params.kind === "person" ? "person" : "";
      return kind ? `#/objects/${kind}/${id}` : `#/objects/${id}`;
    }
    return "#/objects";
  }
  if (root === "robot") {
    if (page === "robot-review") return "#/robot/review";
    if (page === "robot-editor" && ROBOT_PURPOSES.includes(params.purpose)) {
      return `#/robot/${params.purpose}`;
    }
    return "#/robot";
  }
  if (page === "maintenance-diagnostics") return "#/maintenance/diagnostics";
  if (page === "maintenance-debug") return "#/maintenance/debug";
  if (page === "maintenance-backup") return "#/maintenance/backup";
  return "#/maintenance";
}

// 旧 hash / data-goto-view 的兼容映射：旧顶级域不再出现在导航里，但入口仍可用。
export const LEGACY_VIEW_PATHS = {
  overview: "#/run",
  settings: "#/robot/review",
  diagnostics: "#/maintenance/diagnostics",
  ledger: "#/run/activity",
  identities: "#/objects",
  groups: "#/objects",
  memories: "#/objects/memory",
  persona: "#/robot/persona",
  extensions: "#/robot/space",
};

export function legacyViewToPath(name) {
  return LEGACY_VIEW_PATHS[name] || "#/run";
}

// 某些旧页内定位（data-goto-section）现在跨任务页；先切路由再聚焦。
export const SECTION_ROUTES = {
  "#settingsGroupConnection": "#/run/connections/config",
  "#bridgePanel": "#/run/connections",
  "#backupSection": "#/maintenance/backup",
  "#backupVerifyGroup": "#/maintenance/backup",
  "#configForm": "#/robot/review",
  "#settingsAdvanced": "#/robot/space",
  "#debugPanel": "#/maintenance/debug",
  "#settingsMetaSection": "#/robot/review",
  "#bridgeInstancesFieldset": "#/run/connections/config",
};

export function routeForSection(selector) {
  return SECTION_ROUTES[selector] || "";
}

export function routeKey(route) {
  const params = route && route.params ? route.params : {};
  const parts = [route?.root || "run", route?.page || "run"];
  if (params.objectId) parts.push(params.kind || "auto", params.objectId);
  if (params.connectionId) parts.push(params.connectionId);
  if (params.recordId) parts.push(params.recordId);
  if (params.purpose) parts.push(params.purpose);
  return parts.join(":");
}
