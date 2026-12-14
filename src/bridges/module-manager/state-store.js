import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BridgeModuleError } from "./errors.js";
import { isPlainObject } from "./schema.js";

export const BRIDGE_STATE_SCHEMA_VERSION = 1;

export function emptyBridgeState() {
  return {
    schemaVersion: BRIDGE_STATE_SCHEMA_VERSION,
    modules: {},
    instances: {},
    uninstalled: {},
  };
}

function normalizeState(raw) {
  if (!isPlainObject(raw)) {
    throw new BridgeModuleError("state_invalid", "Bridge 状态文件必须是 JSON 对象", { status: 500 });
  }
  const version = raw.schemaVersion ?? 1;
  if (version !== BRIDGE_STATE_SCHEMA_VERSION) {
    throw new BridgeModuleError(
      "state_version_unsupported",
      `不支持的 Bridge 状态版本 ${String(version)}`,
      { status: 500 },
    );
  }
  const state = emptyBridgeState();
  if (isPlainObject(raw.modules)) {
    for (const [moduleId, record] of Object.entries(raw.modules)) {
      if (isPlainObject(record)) state.modules[moduleId] = structuredClone(record);
    }
  }
  if (isPlainObject(raw.instances)) {
    for (const [instanceId, record] of Object.entries(raw.instances)) {
      if (isPlainObject(record)) state.instances[instanceId] = structuredClone(record);
    }
  }
  if (isPlainObject(raw.uninstalled)) {
    for (const [moduleId, record] of Object.entries(raw.uninstalled)) {
      if (isPlainObject(record)) state.uninstalled[moduleId] = structuredClone(record);
    }
  }
  return state;
}

/**
 * Serialized JSON state store for non-secret bridge module settings, instance
 * configs and credential pointers. Secret values themselves never go here.
 */
export class BridgeStateStore {
  #state = null;
  #queue = Promise.resolve();
  #counter = 0;

  constructor({ statePath, clock = () => Date.now() } = {}) {
    if (typeof statePath !== "string" || !statePath.trim()) {
      throw new TypeError("BridgeStateStore 需要 statePath");
    }
    this.statePath = path.resolve(statePath);
    this._clock = clock;
  }

  async #loadFromDisk() {
    let text;
    try {
      text = await readFile(this.statePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") {
        this.#state = emptyBridgeState();
        return;
      }
      throw new BridgeModuleError("state_unreadable", `无法读取 Bridge 状态文件: ${error?.message ?? error}`, {
        status: 500,
      });
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new BridgeModuleError("state_invalid", "Bridge 状态文件不是合法 JSON", { status: 500 });
    }
    this.#state = normalizeState(parsed);
  }

  async #ensureLoaded() {
    if (this.#state === null) await this.#loadFromDisk();
    return this.#state;
  }

  async snapshot() {
    await this.#ensureLoaded();
    return structuredClone(this.#state);
  }

  async #write(state) {
    await mkdir(path.dirname(this.statePath), { recursive: true });
    const tempPath = `${this.statePath}.${process.pid}.${++this.#counter}.tmp`;
    const body = `${JSON.stringify(state, null, 2)}\n`;
    try {
      await writeFile(tempPath, body, { encoding: "utf8", mode: 0o600 });
      await rename(tempPath, this.statePath);
    } catch (error) {
      await unlink(tempPath).catch(() => {});
      throw new BridgeModuleError("state_write_failed", `无法写入 Bridge 状态文件: ${error?.message ?? error}`, {
        status: 500,
      });
    }
  }

  /**
   * Runs one serialized read-modify-write. The mutator receives a deep-cloned draft;
   * if it throws, nothing is committed.
   */
  mutate(mutator) {
    if (typeof mutator !== "function") throw new TypeError("mutate 需要函数");
    const run = this.#queue.then(async () => {
      await this.#ensureLoaded();
      const draft = structuredClone(this.#state);
      const value = await mutator(draft);
      await this.#write(draft);
      this.#state = draft;
      return value;
    });
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
