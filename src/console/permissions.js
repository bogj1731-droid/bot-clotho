/**
 * 控制台操作权限 scope（Clotho v2 · 11-ConsoleRestore 后端切片）。
 *
 * 当前身份层仍是本机回环 + Bearer（见 src/server.js）。本模块只在其上按
 * 方法/路径声明“该操作需要哪个 scope”，不引入登录、账号或角色体系。
 * createWebServer 未注入 consoleScopes 时默认授予全部 scope，保持旧单管理员
 * 调用兼容；注入数组/Set 时仅授予列出的 scope。
 */

export const CONSOLE_SCOPE_NAMES = Object.freeze([
  "config:read",
  "config:write",
  "console:read",
  "ledger:read",
  "memory:read",
  "memory:write",
  "profile:read",
  "profile:write",
  "persona:read",
  "persona:publish",
  "bridge:read",
  "bridge:manage",
  "task:read",
  "task:cancel",
  "extension:read",
  "extension:manage",
  "debug:manage",
  "backup:read",
  "backup:create",
  "backup:upload",
  "restore:validate",
  "restore:execute",
  "cutover:read",
  "cutover:write",
  // 既有非 11 核心路由组也纳入统一检查，避免受限会话从旁路进入。
  "governance:read",
  "governance:write",
  "sticker:read",
  "sticker:manage",
  "qzone:read",
  "qzone:manage",
  "reconnect:manage",
]);

export const ALL_CONSOLE_SCOPES = CONSOLE_SCOPE_NAMES;
export const DEFAULT_CONSOLE_SCOPES = CONSOLE_SCOPE_NAMES;

const CONSOLE_SCOPE_SET = new Set(CONSOLE_SCOPE_NAMES);

/**
 * 规范化 consoleScopes 注入：undefined/null 表示默认全部 scope；
 * 数组或 Set 仅授权其中列出的已知 scope。未知名称直接拒绝，避免拼写错误
 * 静默扩大或缩小权限。
 */
export function normalizeConsoleScopes(value) {
  if (value === undefined || value === null) {
    return new Set(CONSOLE_SCOPE_NAMES);
  }
  if (!Array.isArray(value) && !(value instanceof Set)) {
    throw new TypeError("consoleScopes 必须是 scope 名称数组或 Set");
  }
  const scopes = new Set();
  for (const scope of value) {
    if (typeof scope !== "string" || !CONSOLE_SCOPE_SET.has(scope)) {
      throw new TypeError(`未知控制台权限 scope：${String(scope)}`);
    }
    scopes.add(scope);
  }
  return scopes;
}

const PROFILE_DETAIL_PATTERN = /^\/api\/console\/profiles\/[^/]+\/(history|explain)$/;

function isReadMethod(method) {
  const verb = String(method ?? "GET").toUpperCase();
  return verb === "GET" || verb === "HEAD";
}

/**
 * 返回访问指定 /api 路由所需的 scope。调用方必须在 Host/Origin/Bearer 校验
 * 之后、读取正文或访问对象/服务之前调用。未列出的 /api 路径按 console:read
 * 处理，确保不存在未经过 scope 检查的旁路。
 */
export function requiredScopeForRoute(method, pathname) {
  const path = String(pathname ?? "");
  const read = isReadMethod(method);
  const verb = String(method ?? "GET").toUpperCase();

  // 11-ConsoleRestore 新统一路由。具体新路由必须先于通用 /api/console 前缀判断。
  if (path === "/api/console/memory" || /^\/api\/console\/memory\/[^/]+$/.test(path)) {
    return read ? "memory:read" : "memory:write";
  }
  if (path === "/api/console/profiles" || PROFILE_DETAIL_PATTERN.test(path)) {
    return read ? "profile:read" : "profile:write";
  }
  if (path === "/api/console/persona") {
    return read ? "persona:read" : "persona:publish";
  }
  if (path === "/api/console/persona/effective") {
    return "console:read";
  }
  if (
    path === "/api/console/persona/drafts" ||
    path.startsWith("/api/console/persona/drafts/")
  ) {
    return verb === "GET" ? "persona:read" : "persona:publish";
  }
  if (path === "/api/console/tasks") {
    return read ? "task:read" : "task:cancel";
  }
  if (path === "/api/console/extensions") {
    return read ? "extension:read" : "extension:manage";
  }
  if (path === "/api/console" || path.startsWith("/api/console/")) {
    return "console:read";
  }

  if (path === "/api/settings") {
    return read ? "config:read" : "config:write";
  }
  if (path === "/api/config") {
    return read ? "config:read" : "config:write";
  }
  if (path === "/api/status" || path === "/api/runtime") {
    return "console:read";
  }
  if (path === "/api/ledger" || path.startsWith("/api/ledger/")) {
    return "ledger:read";
  }
  if (path === "/api/debug" || path.startsWith("/api/debug/")) {
    return "debug:manage";
  }

  if (path === "/api/backups") {
    return "backup:read";
  }
  if (path === "/api/backup") {
    return "backup:create";
  }
  if (path === "/api/backup/uploads") {
    return "backup:upload";
  }
  if (path === "/api/restore/validate") {
    return "restore:validate";
  }

  if (path === "/api/bridges" || path.startsWith("/api/bridges/")) {
    return read ? "bridge:read" : "bridge:manage";
  }
  if (path === "/api/cutover" || path.startsWith("/api/cutover/")) {
    if (path === "/api/cutover/status") {
      return read ? "cutover:read" : "cutover:write";
    }
    if (path === "/api/cutover/backup") {
      return verb === "POST" ? "backup:create" : "backup:read";
    }
    if (path === "/api/cutover/backup/validate") {
      return "restore:validate";
    }
    if (path === "/api/cutover/restore") {
      return "restore:execute";
    }
    if (
      path === "/api/cutover/preview-migration" ||
      path === "/api/cutover/switch" ||
      path === "/api/cutover/rollback"
    ) {
      return "cutover:write";
    }
    return read ? "cutover:read" : "cutover:write";
  }

  // 旧入口保留兼容，但同样纳入 scope 映射，不能成为受限会话的旁路。
  if (path === "/api/memories" || path.startsWith("/api/memories/")) {
    return read ? "memory:read" : "memory:write";
  }
  if (path === "/api/pause") {
    return "config:write";
  }

  if (path === "/api/governance" || path.startsWith("/api/governance/")) {
    return read ? "governance:read" : "governance:write";
  }
  if (path === "/api/stickers" || path.startsWith("/api/stickers/")) {
    return read ? "sticker:read" : "sticker:manage";
  }
  if (path === "/api/qzone" || path.startsWith("/api/qzone/")) {
    return read ? "qzone:read" : "qzone:manage";
  }
  if (path === "/api/reconnect") {
    return "reconnect:manage";
  }

  // 已 410 的退役入口仍按对应领域分类；默认全 scope 时行为仍为 410。
  if (path === "/api/chat") {
    return "console:read";
  }
  if (path === "/api/export") {
    return "ledger:read";
  }
  if (path === "/api/import") {
    return "config:write";
  }

  return "console:read";
}
