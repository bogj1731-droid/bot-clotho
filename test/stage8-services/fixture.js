import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { defaultConfig, loadConfig, saveConfig } from "../../src/config.js";
import { createWebServer, listenLocal } from "../../src/server.js";

export const TOKEN = "test-console-token-1234567890";

export function authHeaders(token = TOKEN) {
  return { authorization: `Bearer ${token}` };
}

export async function api(base, token, method, pathname, body) {
  return fetch(`${base}${pathname}`, {
    method,
    headers: {
      ...authHeaders(token),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export async function createFixture(t, options = {}) {
  // Tests that need to seed a real SQLite storage must create the root first,
  // open storage on it, then pass that same root here.
  const root = options.root ?? (await mkdtemp(path.join(tmpdir(), "alice-stage8-")));
  const publicDir = path.join(root, "public");
  await mkdir(path.join(root, "data"), { recursive: true });
  await mkdir(publicDir, { recursive: true });
  await writeFile(path.join(publicDir, "index.html"), "<!doctype html><title>console</title>\n");
  if (options.config) {
    await writeFile(
      path.join(root, "data", "config.json"),
      `${JSON.stringify(options.config, null, 2)}\n`,
    );
  }
  let config = await loadConfig(root);
  let saveCount = 0;

  const server = createWebServer({
    root,
    stateRoot: root,
    publicDir,
    token: TOKEN,
    getConfig: () => config,
    saveConfig: async (stateRoot, patch, saveOptions = {}) => {
      saveCount += 1;
      config = await saveConfig(stateRoot, patch, saveOptions);
      return config;
    },
    store: options.store ?? {},
    engine: options.engine ?? { handle: async () => ({}) },
    rhythm: options.rhythm ?? null,
    budget: options.budget ?? null,
    actions: options.actions ?? null,
    readGate: options.readGate ?? null,
    storage: options.storage ?? null,
    backupManager: options.backupManager ?? null,
    debugSessions: options.debugSessions ?? null,
    qzone: options.qzone ?? null,
    qzoneComments: options.qzoneComments ?? null,
    stickers: options.stickers ?? null,
    autonomy: options.autonomy ?? null,
    reconnect: options.reconnect ?? null,
    governance: options.governance ?? null,
    logger: { error() {}, warn() {}, info() {}, log() {} },
  });
  const address = await listenLocal(server, 0);
  t.after(async () => {
    await new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(resolve);
    });
    await options.storage?.close?.();
    await rm(root, { recursive: true, force: true });
  });
  return {
    root,
    base: `http://127.0.0.1:${address.port}`,
    token: TOKEN,
    getConfig: () => config,
    saveCount: () => saveCount,
  };
}
