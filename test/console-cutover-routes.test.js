import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";

import { defaultConfig } from "../src/config.js";
import { CutoverService } from "../src/cutover/service.js";
import { createWebServer } from "../src/server.js";

const TOKEN = "t11-console-cutover-test-token";

async function fixture(t, { withCutover = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "t11-console-cutover-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let config = structuredClone(defaultConfig);
  const store = {
    async memories() {
      return [];
    },
    async memoryScopes() {
      return [];
    },
    async remember() {
      return { id: "m-1" };
    },
    async forget() {
      return true;
    },
    async clearMemories() {
      return 0;
    },
    async exportData() {
      return { version: 2 };
    },
    async importData() {
      return {};
    },
    async backup() {
      return "";
    },
  };
  const engine = {
    async handle() {
      return { text: "", faces: [], images: [] };
    },
    async status() {
      return {};
    },
  };
  let cutoverService = null;
  if (withCutover) {
    // 与 src/index.js 相同：flag 从当前生效配置读取，只有严格 true 才开启。
    cutoverService = new CutoverService({
      root,
      providers: {
        get httpRestoreEnabled() {
          return config?.backup?.httpRestoreEnabled === true;
        },
      },
    });
  }
  const server = createWebServer({
    root,
    stateRoot: root,
    token: TOKEN,
    getConfig: () => config,
    saveConfig: async () => config,
    store,
    engine,
    cutoverService,
    logger: { error() {} },
  });
  return {
    server,
    setHttpRestoreEnabled(value) {
      config = {
        ...config,
        backup: { ...config.backup, httpRestoreEnabled: value },
      };
    },
  };
}

// 不调用 listen：直接在已创建的 http.Server 上触发 request 事件，避免占用真实端口。
function request(server, {
  method = "GET",
  route = "/api/cutover/status",
  headers = {},
  body = null,
  host = "127.0.0.1:3210",
  port = 3210,
} = {}) {
  const payload = body === null ? null : Buffer.from(body, "utf8");
  const req = Readable.from(payload ? [payload] : []);
  req.method = method;
  req.url = route;
  req.headers = {
    host,
    authorization: `Bearer ${TOKEN}`,
    ...headers,
  };
  if (payload) {
    if (!Object.hasOwn(headers, "content-type")) {
      req.headers["content-type"] = "application/json";
    }
    if (!Object.hasOwn(headers, "content-length")) {
      req.headers["content-length"] = String(payload.length);
    }
  }
  req.socket = { localPort: port };
  return new Promise((resolve) => {
    const res = {
      writableEnded: false,
      writeHead(status, responseHeaders) {
        this.statusCode = status;
        this.responseHeaders = responseHeaders;
      },
      end(chunk) {
        this.writableEnded = true;
        const text = chunk ? Buffer.from(chunk).toString("utf8") : "";
        resolve({
          statusCode: this.statusCode,
          headers: this.responseHeaders,
          text,
          json: text ? JSON.parse(text) : null,
        });
      },
    };
    server.emit("request", req, res);
  });
}

test("createWebServer 挂载 CutoverService 并复用 Host/Origin/Bearer 边界", async (t) => {
  const { server, setHttpRestoreEnabled } = await fixture(t);

  const unauthorized = await request(server, {
    headers: { authorization: "" },
  });
  assert.equal(unauthorized.statusCode, 401);
  assert.equal(unauthorized.json.code, "UNAUTHORIZED");

  const badHost = await request(server, {
    headers: { host: "evil.example:3210" },
  });
  assert.equal(badHost.statusCode, 403);
  assert.equal(badHost.json.code, "BAD_HOST");

  const badOrigin = await request(server, {
    headers: { origin: "http://evil.example:3210" },
  });
  assert.equal(badOrigin.statusCode, 403);
  assert.equal(badOrigin.json.code, "BAD_ORIGIN");

  const status = await request(server, {
    headers: { origin: "http://127.0.0.1:3210" },
  });
  assert.equal(status.statusCode, 200);
  assert.equal(status.json.ok, true);
  assert.equal(status.json.control.revision, 0);
  assert.equal(status.json.signals.outboundAllowed, false);
  const restoreItem = status.json.features.find((item) => item.id === "restore-http");
  assert.equal(restoreItem.enabled, false);
  assert.equal(restoreItem.status, "disabled");

  setHttpRestoreEnabled(true);
  const enabledStatus = await request(server);
  assert.equal(enabledStatus.statusCode, 200);
  const enabledRestoreItem = enabledStatus.json.features.find(
    (item) => item.id === "restore-http",
  );
  assert.equal(enabledRestoreItem.enabled, true);
  assert.equal(enabledRestoreItem.status, "ok");
});

test("默认关闭时 /api/cutover/restore 返回 403 且不执行恢复", async (t) => {
  const { server } = await fixture(t);
  const response = await request(server, {
    method: "POST",
    route: "/api/cutover/restore",
    body: JSON.stringify({
      backupDir: "/tmp/t11-backup-not-used",
      targetRoot: "/tmp/t11-target-not-used",
      revocationsPath: "/tmp/t11-revocations-not-used.jsonl",
      operationId: "t11-restore-op",
      maintenance: {
        confirmed: true,
        writersStopped: true,
        writerFence: "t11-test-fence",
      },
    }),
  });
  assert.equal(response.statusCode, 403);
  assert.equal(response.json.ok, false);
  assert.equal(response.json.error.code, "RESTORE_HTTP_DISABLED");
  assert.equal(response.json.error.retryable, false);
});

test("无 cutoverService 时 /api/cutover/* 返回 503 且旧路由保持可用", async (t) => {
  const { server } = await fixture(t, { withCutover: false });

  const status = await request(server);
  assert.equal(status.statusCode, 503);
  assert.equal(status.json.ok, false);
  assert.equal(status.json.error.code, "CUTOVER_UNAVAILABLE");

  const restore = await request(server, {
    method: "POST",
    route: "/api/cutover/restore",
    body: "{}",
  });
  assert.equal(restore.statusCode, 503);
  assert.equal(restore.json.error.code, "CUTOVER_UNAVAILABLE");

  const memories = await request(server, { route: "/api/memories" });
  assert.equal(memories.statusCode, 200);
  assert.ok(Array.isArray(memories.json.memories));

  const bridges = await request(server, { route: "/api/bridges" });
  assert.equal(bridges.statusCode, 200);
  assert.equal(bridges.json.available, false);
});
