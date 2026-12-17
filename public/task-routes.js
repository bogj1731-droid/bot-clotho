// 本地应用式控制台的纯路由表与快捷命令索引：不碰 DOM，便于单独校验，也让 app.js 只有一个 hash 解析来源。
// URL 仅保存非秘密的路由标识：实例 id、对象 id、记录 id、配置分组、维护分栏；绝不放入令牌、正文或草稿。

export const ROOT_KEYS = [
  "home",
  "connections",
  "activity",
  "objects",
  "config",
  "tools",
  "maintenance",
];

export const ROOT_TITLES = {
  home: "总览",
  connections: "连接",
  activity: "活动",
  objects: "对象与记忆",
  config: "配置",
  tools: "空间与表情",
  maintenance: "维护",
};

export const PAGE_TITLES = {
  home: "总览",
  "connections-status": "连接 · 实例状态",
  "connections-config": "连接 · 连接配置",
  "connections-detail": "连接 · 实例详情",
  "activity-list": "活动",
  "activity-detail": "活动 · 记录详情",
  "objects-directory": "对象与记忆",
  "objects-detail": "对象与记忆 · 会话详情",
  "objects-memory": "对象与记忆 · 会话记忆",
  "objects-profile": "对象与记忆 · 对象画像",
  "config-editor": "配置",
  "config-review": "配置 · 核对并保存",
  "tools-stickers": "空间与表情 · 表情库",
  "tools-qzone": "空间与表情 · QQ 空间",
  "maintenance-diagnostics": "维护 · 排查与诊断",
  "maintenance-debug": "维护 · 临时调试",
  "maintenance-backup": "维护 · 备份与验证",
};

export const ROBOT_PURPOSES = ["model", "persona", "interaction", "space"];

export const CONSOLE_COMMANDS = [
  {
    id: "cmd-home",
    label: "总览与首次引导",
    section: "日常工作",
    keywords: "总览 首页 运行 状态 引导 新手 首次配置 overview home status",
    route: "#/home",
  },
  {
    id: "cmd-connections",
    label: "连接状态与 Bridge 实例",
    section: "日常工作",
    keywords: "连接 bridge 实例 启动 停止 切换 账号核验 napcat llbot lagrange onebot qq",
    route: "#/connections",
  },
  {
    id: "cmd-connections-config",
    label: "编辑连接配置 / 添加 Bridge 实例",
    section: "日常工作",
    keywords: "连接配置 添加实例 新建连接 onebot url token qq appid secret bridge mode",
    route: "#/connections/config",
  },
  {
    id: "cmd-activity",
    label: "活动记录与账本查询",
    section: "日常工作",
    keywords: "活动 记录 账本 时间线 导出 筛选 ledger activity log",
    route: "#/activity",
  },
  {
    id: "cmd-objects",
    label: "查找人物 / 群与会话范围",
    section: "日常工作",
    keywords: "对象 人物 群 身份 关系 会话 scope context objects person group",
    route: "#/objects",
  },
  {
    id: "cmd-memory",
    label: "管理会话长期记忆",
    section: "日常工作",
    keywords: "记忆 长期记忆 新增记忆 清空记忆 memory scope",
    route: "#/objects/memory",
  },
  {
    id: "cmd-profile",
    label: "读取与修订对象画像",
    section: "日常工作",
    keywords: "画像 用户画像 群画像 ingest correct forget profile subjectKey",
    route: "#/objects/profile",
    focusSelector: "#profileSubjectKey",
  },
  {
    id: "cmd-config-model",
    label: "配置 · 基础与模型（含 AI Key 与演示模式）",
    section: "配置",
    keywords: "模型 ai api key base url 思考强度 联网搜索 工具调用 演示模式 demo",
    route: "#/config/model",
  },
  {
    id: "cmd-config-persona",
    label: "配置 · 人格与人格草稿",
    section: "配置",
    keywords: "人格 汐 alice 提示词 草稿 批准 发布 persona draft publish",
    route: "#/config/persona",
  },
  {
    id: "cmd-config-interaction",
    label: "配置 · 互动、名单与安全策略",
    section: "配置",
    keywords: "互动 策略 白名单 允许的用户 允许的群 冷却 打字延迟 回访 离开 预设 policy",
    route: "#/config/interaction",
  },
  {
    id: "cmd-config-space",
    label: "配置 · 空间策略、扩展开关与定时空间",
    section: "配置",
    keywords: "空间 扩展 向量 媒体 评论轮询 定时空间 autonomy extensions qzone",
    route: "#/config/space",
  },
  {
    id: "cmd-config-review",
    label: "核对未保存草稿 / 处理 409 冲突",
    section: "配置",
    keywords: "核对 保存 草稿 冲突 409 版本 字段元数据 review diff settings",
    route: "#/config/review",
  },
  {
    id: "cmd-tools-stickers",
    label: "空间与表情 · 表情库与上传",
    section: "内容工具",
    keywords: "表情 表情包 贴纸 上传表情 标签 sticker",
    route: "#/tools/stickers",
  },
  {
    id: "cmd-tools-qzone",
    label: "空间与表情 · QQ 空间登录与发说说",
    section: "内容工具",
    keywords: "空间 说说 发布 登录 评论检查 qzone publish",
    route: "#/tools/qzone",
  },
  {
    id: "cmd-maintenance-diagnostics",
    label: "维护 · 排查问题、重连与候选任务",
    section: "系统维护",
    keywords: "诊断 排查 重连 定时任务 候选任务 门禁 diagnostics reconnect tasks",
    route: "#/maintenance/diagnostics",
  },
  {
    id: "cmd-maintenance-debug",
    label: "维护 · 临时调试覆盖",
    section: "系统维护",
    keywords: "调试 临时覆盖 debug overlay session",
    route: "#/maintenance/debug",
  },
  {
    id: "cmd-maintenance-backup",
    label: "维护 · 备份创建与恢复前验证",
    section: "系统维护",
    keywords: "备份 快照 恢复 验证 上传 backup restore validate",
    route: "#/maintenance/backup",
  },
];

const DEFAULT_ROUTE = { root: "home", page: "home", params: {} };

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
  if (root === "home") return { root: "home", page: "home", params: {} };
  if (root === "connections") return parseConnections(rest);
  if (root === "activity") return parseActivity(rest);
  if (root === "objects") return parseObjects(rest);
  if (root === "config") return parseConfig(rest);
  if (root === "tools") return parseTools(rest);
  if (root === "maintenance") return parseMaintenance(rest);

  // 兼容旧的四根任务路由（#/run*、#/robot*）与旧九域名称
  if (root === "run") return parseLegacyRun(rest);
  if (root === "robot") return parseConfig(rest);
  if (LEGACY_VIEW_PATHS[root]) return parseRoute(LEGACY_VIEW_PATHS[root]);

  return { ...DEFAULT_ROUTE, params: {} };
}

function parseConnections(rest) {
  if (rest.length === 0) {
    return { root: "connections", page: "connections-status", params: {} };
  }
  if (rest[0] === "config" && rest.length === 1) {
    return { root: "connections", page: "connections-config", params: {} };
  }
  if (rest.length === 1) {
    return {
      root: "connections",
      page: "connections-detail",
      params: { connectionId: rest[0] },
    };
  }
  return { root: "connections", page: "connections-status", params: {} };
}

function parseActivity(rest) {
  if (rest.length === 0) {
    return { root: "activity", page: "activity-list", params: {} };
  }
  if (rest.length === 1) {
    return {
      root: "activity",
      page: "activity-detail",
      params: { recordId: rest[0] },
    };
  }
  return { root: "activity", page: "activity-list", params: {} };
}

function parseLegacyRun(rest) {
  if (rest.length === 0) return { root: "home", page: "home", params: {} };
  if (rest[0] === "connections") return parseConnections(rest.slice(1));
  if (rest[0] === "activity") return parseActivity(rest.slice(1));
  return { root: "home", page: "home", params: {} };
}

function parseObjects(rest) {
  if (rest.length === 0) {
    return { root: "objects", page: "objects-directory", params: {} };
  }
  if (rest.length === 1 && rest[0] === "memory") {
    return { root: "objects", page: "objects-memory", params: {} };
  }
  if (rest.length === 1 && rest[0] === "profile") {
    return { root: "objects", page: "objects-profile", params: {} };
  }
  if (rest.length === 2 && (rest[0] === "person" || rest[0] === "group")) {
    return {
      root: "objects",
      page: "objects-detail",
      params: { kind: rest[0], objectId: rest[1] },
    };
  }
  if (rest.length === 1) {
    return {
      root: "objects",
      page: "objects-detail",
      params: { kind: "", objectId: rest[0] },
    };
  }
  return { root: "objects", page: "objects-directory", params: {} };
}

function parseConfig(rest) {
  if (rest.length === 0) {
    return { root: "config", page: "config-editor", params: { purpose: "model" } };
  }
  if (rest[0] === "review" && rest.length === 1) {
    return { root: "config", page: "config-review", params: {} };
  }
  if (rest.length === 1 && ROBOT_PURPOSES.includes(rest[0])) {
    return { root: "config", page: "config-editor", params: { purpose: rest[0] } };
  }
  return { root: "config", page: "config-editor", params: { purpose: "model" } };
}

function parseTools(rest) {
  if (rest.length === 1 && rest[0] === "qzone") {
    return { root: "tools", page: "tools-qzone", params: {} };
  }
  return { root: "tools", page: "tools-stickers", params: {} };
}

function parseMaintenance(rest) {
  if (rest.length === 0 || rest[0] === "diagnostics") {
    return { root: "maintenance", page: "maintenance-diagnostics", params: {} };
  }
  if (rest.length === 1 && rest[0] === "debug") {
    return { root: "maintenance", page: "maintenance-debug", params: {} };
  }
  if (rest.length === 1 && rest[0] === "backup") {
    return { root: "maintenance", page: "maintenance-backup", params: {} };
  }
  return { root: "maintenance", page: "maintenance-diagnostics", params: {} };
}

function encoded(segment) {
  return encodeURIComponent(segment);
}

export function buildPath(route) {
  const root = route && ROOT_TITLES[route.root] ? route.root : "home";
  const page = route && typeof route.page === "string" ? route.page : "home";
  const params = (route && route.params) || {};

  if (root === "home") return "#/home";
  if (root === "connections") {
    if (page === "connections-config") return "#/connections/config";
    if (page === "connections-detail" && params.connectionId) {
      return `#/connections/${encoded(String(params.connectionId))}`;
    }
    return "#/connections";
  }
  if (root === "activity") {
    if (page === "activity-detail" && params.recordId) {
      return `#/activity/${encoded(String(params.recordId))}`;
    }
    return "#/activity";
  }
  if (root === "objects") {
    if (page === "objects-memory") return "#/objects/memory";
    if (page === "objects-profile") return "#/objects/profile";
    if (page === "objects-detail") {
      const id = encoded(String(params.objectId ?? ""));
      const kind =
        params.kind === "group"
          ? "group"
          : params.kind === "person"
            ? "person"
            : "";
      return kind ? `#/objects/${kind}/${id}` : `#/objects/${id}`;
    }
    return "#/objects";
  }
  if (root === "config") {
    if (page === "config-review") return "#/config/review";
    const purpose = ROBOT_PURPOSES.includes(params.purpose)
      ? params.purpose
      : "model";
    return `#/config/${purpose}`;
  }
  if (root === "tools") {
    if (page === "tools-qzone") return "#/tools/qzone";
    return "#/tools/stickers";
  }
  if (page === "maintenance-debug") return "#/maintenance/debug";
  if (page === "maintenance-backup") return "#/maintenance/backup";
  return "#/maintenance/diagnostics";
}

// 旧 hash / data-goto-view 的兼容映射
export const LEGACY_VIEW_PATHS = {
  run: "#/home",
  overview: "#/home",
  settings: "#/config/model",
  robot: "#/config/model",
  diagnostics: "#/maintenance/diagnostics",
  ledger: "#/activity",
  identities: "#/objects",
  groups: "#/objects",
  memories: "#/objects/memory",
  persona: "#/config/persona",
  extensions: "#/config/space",
};

export function legacyViewToPath(name) {
  return LEGACY_VIEW_PATHS[name] || "#/home";
}

// 跨区定位兼容映射
export const SECTION_ROUTES = {
  "#settingsGroupConnection": "#/connections/config",
  "#bridgePanel": "#/connections",
  "#backupSection": "#/maintenance/backup",
  "#backupVerifyGroup": "#/maintenance/backup",
  "#configForm": "#/config/review",
  "#settingsAdvanced": "#/config/space",
  "#debugPanel": "#/maintenance/debug",
  "#settingsMetaSection": "#/config/review",
  "#bridgeInstancesFieldset": "#/connections/config",
};

export function routeForSection(selector) {
  return SECTION_ROUTES[selector] || "";
}

export function routeKey(route) {
  const params = route && route.params ? route.params : {};
  const parts = [route?.root || "home", route?.page || "home"];
  if (params.objectId) parts.push(params.kind || "auto", params.objectId);
  if (params.connectionId) parts.push(params.connectionId);
  if (params.recordId) parts.push(params.recordId);
  if (params.purpose) parts.push(params.purpose);
  return parts.join(":");
}
