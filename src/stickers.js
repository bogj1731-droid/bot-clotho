import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";

import { chat as defaultChat } from "./ai.js";
import { loadPersonaSnapshot } from "./persona/loader.js";

const INDEX_VERSION = 1;
const MAX_REJECTED = 500;
const MAX_TAGS = 8;
const MAX_TAG_LENGTH = 16;
const MAX_SUMMARY_LENGTH = 240;
const MAX_REDIRECTS = 3;
const MAX_SENT_HISTORY = 100;

const DEFAULT_STICKER_CONFIG = Object.freeze({
  enabled: true,
  autoCollect: true,
  maxItems: 1000,
  maxFileSizeBytes: 4 * 1024 * 1024,
  minCuteScore: 0.6,
  minInterestingScore: 0.75,
  proactiveCooldownMinutes: 5,
});

function isPlainObject(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function clamp01(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0;
  return Math.min(1, Math.max(0, number));
}

function normalizeTags(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const tags = [];
  for (const item of value) {
    const tag = String(item ?? "")
      .trim()
      .replace(/\s+/gu, " ")
      .slice(0, MAX_TAG_LENGTH);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
    if (tags.length >= MAX_TAGS) break;
  }
  return tags;
}

function normalizeSummary(value, fallback) {
  const text = String(value ?? "")
    .trim()
    .replace(/\s+/gu, " ");
  return (text || fallback).slice(0, MAX_SUMMARY_LENGTH);
}

function parseJsonObject(text) {
  const source = String(text ?? "").trim();
  if (!source) return null;
  const unfenced = source
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  for (const candidate of [unfenced, source]) {
    try {
      const parsed = JSON.parse(candidate);
      if (isPlainObject(parsed)) return parsed;
    } catch {
      // Try the next candidate.
    }
  }
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(unfenced.slice(start, end + 1));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function detectImage(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12) return null;
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return { ext: "png", mime: "image/png" };
  }
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  const gif = bytes.subarray(0, 6).toString("ascii");
  if (gif === "GIF87a" || gif === "GIF89a") {
    return { ext: "gif", mime: "image/gif" };
  }
  if (
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: "webp", mime: "image/webp" };
  }
  return null;
}

function mimeForFile(file) {
  switch (path.extname(String(file ?? "")).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return "image/jpeg";
  }
}

function isStickerAttachment(attachment) {
  if (!isPlainObject(attachment)) return false;
  if (attachment.type !== "image") return false;
  const subType = Number(attachment.subType ?? attachment.sub_type ?? 0);
  if (subType === 1) return true;
  return /动画表情|表情包|贴纸/u.test(String(attachment.summary ?? ""));
}

function isStickerLikeAttachment(attachment) {
  return isPlainObject(attachment) &&
    (attachment.type === "mface" || isStickerAttachment(attachment));
}

function sourceKeyFor(attachment) {
  const file = path.basename(String(attachment?.file ?? ""));
  const match = /^([a-f0-9]{32})(?:\.[a-z0-9]+)?$/iu.exec(file);
  return match ? `md5:${match[1].toLowerCase()}` : null;
}

function isPrivateAddress(address) {
  if (!net.isIP(address)) return true;
  if (net.isIPv4(address)) {
    const parts = address.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return false;
  }
  const normalized = address.toLowerCase();
  if (normalized === "::1" || normalized === "::" || normalized === "0:0:0:0:0:0:0:1") {
    return true;
  }
  if (
    normalized.startsWith("fc") ||
    normalized.startsWith("fd") ||
    normalized.startsWith("fe8") ||
    normalized.startsWith("fe9") ||
    normalized.startsWith("fea") ||
    normalized.startsWith("feb")
  ) {
    return true;
  }
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/u);
  return mapped ? isPrivateAddress(mapped[1]) : false;
}

async function assertPublicHttpsUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TypeError("表情图片地址无效");
  }
  if (url.protocol !== "https:") {
    throw new TypeError("表情图片只允许 HTTPS 地址");
  }
  const hostname = url.hostname.toLowerCase();
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local")
  ) {
    throw new TypeError("表情图片地址不允许指向本机");
  }
  let addresses;
  if (net.isIP(hostname)) {
    addresses = [{ address: hostname }];
  } else {
    addresses = await lookup(hostname, { all: true });
  }
  if (!addresses.length) throw new TypeError("表情图片域名无法解析");
  if (addresses.some((item) => isPrivateAddress(item.address))) {
    throw new TypeError("表情图片地址不允许指向内网");
  }
  return url;
}

async function readLimitedBody(response, maxBytes) {
  if (!response.body) {
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > maxBytes) throw new TypeError("表情图片过大");
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new TypeError("表情图片过大");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release failures.
    }
  }
  return Buffer.concat(chunks);
}

async function fetchImageBytes(urlValue, { fetchImpl, maxBytes, timeoutMs = 20_000 }) {
  if (typeof fetchImpl !== "function") throw new TypeError("当前环境不支持网络请求");
  let current = String(urlValue);
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
    await assertPublicHttpsUrl(current);
    const signal = AbortSignal.timeout(timeoutMs);
    const response = await fetchImpl(current, { redirect: "manual", signal });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) throw new TypeError("表情图片重定向缺少地址");
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) throw new TypeError(`表情图片下载失败（HTTP ${response.status}）`);
    const buffer = await readLimitedBody(response, maxBytes);
    if (!buffer.length) throw new TypeError("表情图片为空");
    return buffer;
  }
  throw new TypeError("表情图片重定向次数过多");
}

async function atomicWriteJson(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const temporary = `${file}.${suffix}.tmp`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  try {
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

export class StickerLibrary {
  constructor({
    root,
    getConfig,
    logger = console,
    chat = defaultChat,
    fetchImpl = globalThis.fetch,
    now = () => new Date(),
    random = Math.random,
    verifySources = null,
    stage3 = null,
  } = {}) {
    if (typeof root !== "string" || !root.trim()) throw new TypeError("root 必须是非空路径");
    if (typeof getConfig !== "function") throw new TypeError("getConfig 必须是函数");
    if (typeof chat !== "function") throw new TypeError("chat 必须是函数");
    if (verifySources !== null && typeof verifySources !== "function") {
      throw new TypeError("verifySources 必须是函数或 null");
    }
    if (
      stage3 !== null &&
      (typeof stage3 !== "object" ||
        typeof stage3.captureWork !== "function" ||
        typeof stage3.runWork !== "function")
    ) {
      throw new TypeError("stage3 必须提供 captureWork/runWork");
    }

    this.root = path.resolve(root);
    this.getConfig = getConfig;
    this.logger = logger;
    this.chat = chat;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.random = random;
    this.verifySources = verifySources;
    this.stage3 = stage3;
    this.dir = path.join(this.root, "data", "stickers");
    this.filesDir = path.join(this.dir, "files");
    this.indexPath = path.join(this.dir, "index.json");
    this.rejectedPath = path.join(this.dir, "rejected.json");
    this.usagePath = path.join(this.dir, "usage.json");
    this.index = { version: INDEX_VERSION, items: [] };
    this.rejected = { version: INDEX_VERSION, items: [] };
    this.usage = { version: INDEX_VERSION, conversations: {} };
    this.queue = Promise.resolve();
    this.initialized = false;
  }

  async init() {
    if (this.initialized) return this;
    await mkdir(this.filesDir, { recursive: true });
    this.index = await this.#readState(this.indexPath, (data) => {
      if (!isPlainObject(data) || !Array.isArray(data.items)) return null;
      return {
        version: INDEX_VERSION,
        items: data.items.filter(
          (item) =>
            isPlainObject(item) &&
            typeof item.id === "string" &&
            typeof item.file === "string" &&
            typeof item.summary === "string",
        ),
      };
    });
    this.rejected = await this.#readState(this.rejectedPath, (data) => {
      if (!isPlainObject(data) || !Array.isArray(data.items)) return null;
      return { version: INDEX_VERSION, items: data.items.filter(isPlainObject) };
    });
    this.usage = await this.#readState(this.usagePath, (data) => {
      if (!isPlainObject(data)) return null;
      return {
        version: INDEX_VERSION,
        conversations: isPlainObject(data.conversations) ? data.conversations : {},
      };
    });
    this.initialized = true;
    return this;
  }

  async #readState(file, normalize) {
    try {
      const parsed = await readJson(file);
      if (parsed === null) {
        return normalize({}) ?? { version: INDEX_VERSION, items: [] };
      }
      const normalized = normalize(parsed);
      if (normalized) return normalized;
      throw new TypeError("文件格式无效");
    } catch (error) {
      try {
        await rename(file, `${file}.broken-${Date.now()}`);
      } catch {
        // Missing or locked file; start empty.
      }
      this.logger?.warn?.(`[stickers] 状态文件无效，已重新开始：${path.basename(file)}`);
      return file === this.usagePath
        ? { version: INDEX_VERSION, conversations: {} }
        : { version: INDEX_VERSION, items: [] };
    }
  }

  #serialize(operation) {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  #config(config) {
    const raw = config?.stickers ?? {};
    return {
      ...DEFAULT_STICKER_CONFIG,
      ...(isPlainObject(raw) ? raw : {}),
    };
  }

  #controlledProvenance(provenance) {
    const access = provenance?.access;
    return (
      isPlainObject(access) &&
      typeof access.routeId === "string" &&
      access.routeId.trim() !== ""
    );
  }

  async #allowStickerCommit(scope) {
    try {
      if (typeof scope.beforeCommit === "function") await scope.beforeCommit();
    } catch (error) {
      this.logger?.debug?.(
        `[stickers] 提交门拒绝：${String(error?.code ?? error?.message ?? error).slice(0, 160)}`,
      );
      return { ok: false, reason: "commit_denied" };
    }
    try {
      const canLearn =
        typeof scope.canLearn === "function"
          ? () => scope.canLearn()
          : typeof this.stage3?.canLearn === "function"
            ? () => this.stage3.canLearn(scope.origin)
            : null;
      if (!canLearn || !(await canLearn())) {
        return { ok: false, reason: "learning_denied" };
      }
    } catch (error) {
      this.logger?.debug?.(
        `[stickers] 学习门拒绝：${String(error?.code ?? error?.message ?? error).slice(0, 160)}`,
      );
      return { ok: false, reason: "learning_denied" };
    }
    return { ok: true };
  }

  isStickerEvent(event) {
    return (
      Array.isArray(event?.attachments) &&
      event.attachments.some(
        (attachment) => attachment?.type === "mface" || isStickerAttachment(attachment),
      )
    );
  }

  #tagCounts(items = this.index.items) {
    const counts = new Map();
    for (const item of items) {
      for (const tag of Array.isArray(item.tags) ? item.tags : []) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
    return counts;
  }

  #scopeAllows(item, access) {
    if (item?.visibility === "public") return true;
    if (item?.visibility !== "route") return false;
    return Boolean(access?.routeId) && item.routeId === access.routeId;
  }

  /**
   * 资源投影：公开（管理员上传）始终可见；会话内自动收藏只允许同 route
   * 且来源仍为 active。无 access 的旧调用保持全量（管理/自测路径），
   * 引擎所有模型可见调用都必须传 access。
   */
  async #visibleItems(access = null) {
    if (!access) return this.index.items;
    const scoped = this.index.items.filter((item) => this.#scopeAllows(item, access));
    if (!scoped.length) return [];
    const publicItems = scoped.filter((item) => item.visibility === "public");
    const routeItems = scoped.filter((item) => item.visibility !== "public");
    if (!routeItems.length) return publicItems;
    if (typeof this.verifySources !== "function") return publicItems;
    const keys = [
      ...new Set(
        routeItems.flatMap((item) =>
          Array.isArray(item.sourceKeys) ? item.sourceKeys : [],
        ),
      ),
    ];
    if (!keys.length) return publicItems;
    try {
      const verification = await this.verifySources(keys);
      if (
        !verification ||
        verification.ok !== true ||
        !(verification.activeKeys instanceof Set)
      ) {
        return publicItems;
      }
      const active = verification.activeKeys;
      return scoped.filter((item) => {
        if (item.visibility === "public") return true;
        const itemKeys = Array.isArray(item.sourceKeys) ? item.sourceKeys : [];
        return itemKeys.length > 0 && itemKeys.every((key) => active.has(key));
      });
    } catch {
      return publicItems;
    }
  }

  async catalog({ access = null } = {}) {
    await this.init();
    const items = await this.#visibleItems(access);
    const tags = [...this.#tagCounts(items).entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"))
      .slice(0, 20)
      .map(([tag]) => tag);
    return {
      count: items.length,
      tags,
      samples: items.slice(-5).map((item) => item.summary),
    };
  }

  async allTags({ access = null } = {}) {
    await this.init();
    const items = await this.#visibleItems(access);
    const tags = [...this.#tagCounts(items).entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"))
      .map(([tag]) => tag);
    return {
      count: items.length,
      tags,
    };
  }

  async list() {
    await this.init();
    return this.index.items.map((item) => ({ ...item }));
  }

  async listPublic() {
    await this.init();
    const items = this.index.items;
    // 兼容旧接口：listPublic 是管理/展示用全量列表，历史实现包含 route/unknown；
    // 模型可见性与真正发送仍由 claim/verifyResource 的 access 过滤决定。
    return items
      .map((item) => ({
        id: item.id,
        summary: item.summary,
        tags: Array.isArray(item.tags) ? [...item.tags] : [],
        category: item.category,
        cuteness: item.cuteness,
        interestingness: item.interestingness,
        createdAt: item.createdAt,
        lastUsedAt: item.lastUsedAt,
        useCount: item.useCount,
        size: item.size,
        contentType: mimeForFile(item.file),
      }))
      .sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? ""));
  }

  async lastStickerAt(conversationKey) {
    await this.init();
    if (typeof conversationKey !== "string" || !conversationKey) return null;
    const value = this.usage.conversations?.[conversationKey]?.lastStickerAt;
    return typeof value === "string" ? value : null;
  }

  async describeEvent(event, { access = null } = {}) {
    await this.init();
    const attachment = (Array.isArray(event?.attachments) ? event.attachments : []).find(
      isStickerLikeAttachment,
    );
    if (!attachment) return null;
    const sourceKey = sourceKeyFor(attachment);
    let known = null;
    if (sourceKey) {
      known = this.index.items.find((item) => item.sourceKey === sourceKey);
    }
    let visible = Boolean(known);
    if (known && access) {
      const usable = await this.#visibleItems(access);
      visible = usable.some((item) => item.id === known.id);
    }
    const summary =
      (visible && known ? known.summary : String(attachment.summary ?? "").trim()) || "";
    const tags = visible && known && Array.isArray(known.tags) ? [...known.tags] : [];
    const imageUrl =
      typeof attachment.url === "string" && /^https:\/\//iu.test(attachment.url)
        ? attachment.url
        : "";
    return {
      summary,
      tags,
      imageUrl,
      known: visible,
    };
  }

  async fileFor(id) {
    await this.init();
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/u.test(id)) return null;
    const entry = this.index.items.find((item) => item.id === id);
    if (!entry) return null;
    const filePath = path.resolve(this.filesDir, entry.file);
    if (!filePath.startsWith(`${this.filesDir}${path.sep}`)) return null;
    return { entry, filePath, contentType: mimeForFile(entry.file) };
  }

  /**
   * 宿主发送前的只读资源核验：按可信 resource ID 查“当前”可见投影。
   * public 表情始终可见；route 表情必须与 access.routeId 相同且来源仍
   * active。这里不 claim、不写索引、不更新使用次数，不做第二事实库。
   *
   * @param {{ id?: string, access?: object|null }} input
   * @returns {Promise<{ ok: true, item: { id: string, visibility: string, routeId: string|null } } | { ok: false, reason: string }>}
   */
  async verifyResource({ id, access = null } = {}) {
    await this.init();
    const resourceId = typeof id === "string" ? id.trim() : "";
    if (!resourceId) return { ok: false, reason: "invalid_resource" };
    // 无 access 的旧管理/自测路径只能看到 public；发送路径必须带可信 access。
    const items =
      access === null || access === undefined
        ? this.index.items.filter((item) => item.visibility === "public")
        : await this.#visibleItems(access);
    const item = items.find((candidate) => candidate.id === resourceId) ?? null;
    if (!item) return { ok: false, reason: "resource_not_visible" };
    return {
      ok: true,
      item: {
        id: item.id,
        visibility: item.visibility === "public" ? "public" : "route",
        routeId: item.visibility === "route" ? item.routeId ?? null : null,
      },
    };
  }

  /**
   * 只读桥接：为即将发送的旧表情提供“当前可见”的短时字节。
   * 先按 verifyResource 重查 access/source，再读原文件；不写索引、
   * 不更新使用次数，dataUrl 只交给本次 adapter，不回写计划或账本。
   */
  async hydrateResource({ id, access = null } = {}) {
    const verified = await this.verifyResource({ id, access });
    if (!verified?.ok) return verified;
    const resolved = await this.fileFor(verified.item.id);
    if (!resolved) return { ok: false, reason: "missing_file" };
    let bytes;
    try {
      bytes = await readFile(resolved.filePath);
    } catch {
      return { ok: false, reason: "missing_file" };
    }
    const mime = resolved.contentType ?? mimeForFile(resolved.entry.file);
    return {
      ok: true,
      dataUrl: `data:${mime};base64,${bytes.toString("base64")}`,
      mime,
      size: bytes.length,
    };
  }

  async remove(id) {
    await this.init();
    return this.#serialize(async () => {
      const index = this.index.items.findIndex((item) => item.id === id);
      if (index < 0) return false;
      const entry = this.index.items[index];
      const next = {
        ...this.index,
        items: this.index.items.filter((item) => item.id !== id),
      };
      await atomicWriteJson(this.indexPath, next);
      this.index = next;
      const filePath = path.resolve(this.filesDir, entry.file);
      if (filePath.startsWith(`${this.filesDir}${path.sep}`)) {
        await rm(filePath, { force: true }).catch(() => {});
      }
      return true;
    });
  }

  /**
   * 删除投影：只清与已删除来源关联的自动收藏资源；管理员上传（无
   * sourceKeys）和 revoke 路径不会被调用，因此不会永久删本人原 route。
   */
  async removeBySourceKeys(sourceKeys = []) {
    await this.init();
    const affected = new Set(
      (Array.isArray(sourceKeys) ? sourceKeys : [])
        .map((key) => String(key ?? "").trim())
        .filter(Boolean),
    );
    if (!affected.size) return { ok: true, removed: 0 };
    return this.#serialize(async () => {
      const removed = this.index.items.filter((item) =>
        (Array.isArray(item.sourceKeys) ? item.sourceKeys : []).some((key) =>
          affected.has(key),
        ),
      );
      if (!removed.length) return { ok: true, removed: 0 };
      const removedIds = new Set(removed.map((item) => item.id));
      const next = {
        ...this.index,
        items: this.index.items.filter((item) => !removedIds.has(item.id)),
      };
      await atomicWriteJson(this.indexPath, next);
      this.index = next;
      for (const entry of removed) {
        const filePath = path.resolve(this.filesDir, entry.file);
        if (filePath.startsWith(`${this.filesDir}${path.sep}`)) {
          await rm(filePath, { force: true }).catch(() => {});
        }
      }
      return { ok: true, removed: removed.length };
    });
  }

  async updateTags(id, tags) {
    await this.init();
    if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/u.test(id)) return null;
    return this.#serialize(async () => {
      const entry = this.index.items.find((item) => item.id === id);
      if (!entry) return null;
      const nextTags = normalizeTags(tags);
      const next = {
        ...this.index,
        items: this.index.items.map((item) =>
          item.id === id ? { ...item, tags: nextTags } : item,
        ),
      };
      await atomicWriteJson(this.indexPath, next);
      this.index = next;
      return { id, tags: [...nextTags] };
    });
  }

  async addUploaded({ bytes, fileName, summary, tags, category, config }) {
    await this.init();
    return this.#serialize(async () => {
      const settings = this.#config(config);
      if (this.index.items.length >= settings.maxItems) {
        return { ok: false, reason: "library_full" };
      }
      if (!Buffer.isBuffer(bytes) || !bytes.length) {
        return { ok: false, reason: "empty_file" };
      }
      if (bytes.length > settings.maxFileSizeBytes) {
        return { ok: false, reason: "too_large" };
      }
      const image = detectImage(bytes);
      if (!image) return { ok: false, reason: "unsupported_type" };

      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (this.index.items.some((item) => item.sha256 === sha256)) {
        return { ok: false, reason: "duplicate" };
      }

      const id = `st_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const fileNameText = path.basename(String(fileName ?? ""));
      const fallbackSummary =
        fileNameText.replace(/\.[^.]+$/u, "").trim() || "上传的表情包";
      const selectedCategory = category === "interesting" ? "interesting" : "cute";
      const entry = {
        id,
        file: `${id}.${image.ext}`,
        sha256,
        sourceKey: null,
        visibility: "public",
        summary: normalizeSummary(summary, fallbackSummary),
        tags: normalizeTags(tags),
        category: selectedCategory,
        cuteness: selectedCategory === "cute" ? 1 : 0.5,
        interestingness: selectedCategory === "interesting" ? 1 : 0,
        createdAt: this.#nowIso(),
        lastUsedAt: null,
        useCount: 0,
        size: bytes.length,
      };
      try {
        await writeFile(path.join(this.filesDir, entry.file), bytes, {
          mode: 0o600,
          flag: "wx",
        });
        this.index.items.push(entry);
        await this.#saveIndex();
      } catch (error) {
        try {
          await rm(path.join(this.filesDir, entry.file), { force: true });
        } catch {
          // Ignore cleanup failures.
        }
        this.index.items = this.index.items.filter((item) => item.id !== id);
        this.logger?.warn?.(`[stickers] 上传保存失败：${String(error?.message ?? error).slice(0, 160)}`);
        return { ok: false, reason: "save_failed" };
      }
      this.logger?.info?.(`[stickers] 已上传表情：${entry.summary}`);
      return { ok: true, entry };
    });
  }

  async observe(event, config, provenance = {}) {
    await this.init();
    const settings = this.#config(config);
    if (!settings.enabled || !settings.autoCollect) return { saved: false, reason: "disabled" };
    if (config?.demo || !config?.ai?.apiKey || config?.policy?.paused) {
      return { saved: false, reason: "unavailable" };
    }
    const attachments = Array.isArray(event?.attachments)
      ? event.attachments.filter(isStickerAttachment)
      : [];
    if (!attachments.length) return { saved: false, reason: "not_sticker" };

    if (!this.stage3) {
      return this.#serialize(() =>
        this.#observeNow(event, attachments[0], config, settings, provenance),
      );
    }

    // 注入统一工作 facade 后，只有带受控 access 的 provenance 才能开始付费分类。
    // 旧无来源调用不猜成 public，也不回落到 raw chat。
    if (!this.#controlledProvenance(provenance)) {
      return { saved: false, reason: "no_source" };
    }
    const access = provenance.access;
    const sourceKey = sourceKeyFor(attachments[0]);
    const options = {
      type: "sticker",
      event,
      route: isPlainObject(access.route) ? access.route : undefined,
      access,
      sourceKeys: Array.isArray(provenance.sourceKeys) ? provenance.sourceKeys : undefined,
      sourceEventIds: Array.isArray(provenance.sourceEventIds)
        ? provenance.sourceEventIds
        : undefined,
      dedupeKey: sourceKey ? `sticker:${access.routeId}:${sourceKey}` : undefined,
      joinExisting: false,
    };
    let origin;
    try {
      origin = this.stage3.captureWork(options);
    } catch (error) {
      this.logger?.warn?.(
        `[stickers] 分类来源捕获失败：${String(error?.code ?? error?.message ?? error).slice(0, 160)}`,
      );
      return { saved: false, reason: "stage3_blocked" };
    }

    return this.#serialize(async () => {
      try {
        return await this.stage3.runWork({ ...options, origin }, async (scope) => {
          const activeConfig = scope?.config ?? config;
          return this.#observeNow(
            event,
            attachments[0],
            activeConfig,
            this.#config(activeConfig),
            provenance,
            scope,
          );
        });
      } catch (error) {
        this.logger?.warn?.(
          `[stickers] 分类工作未执行：${String(error?.code ?? error?.message ?? error).slice(0, 160)}`,
        );
        return { saved: false, reason: "stage3_blocked" };
      }
    });
  }

  async #observeNow(event, attachment, config, settings, provenance = {}, scope = null) {
    const libraryCount = this.index.items.length;
    if (libraryCount >= settings.maxItems) {
      return { saved: false, reason: "library_full" };
    }

    const sourceKey = sourceKeyFor(attachment);
    if (sourceKey) {
      const known = this.#isKnown(sourceKey, null);
      if (known) return { saved: false, reason: "duplicate" };
    }
    const url = String(attachment?.url ?? "");
    if (!url) return { saved: false, reason: "missing_url" };

    let bytes;
    try {
      bytes = await fetchImageBytes(url, {
        fetchImpl: this.fetchImpl,
        maxBytes: Math.min(settings.maxFileSizeBytes, 8 * 1024 * 1024),
      });
    } catch (error) {
      this.logger?.debug?.(`[stickers] 下载失败：${String(error?.message ?? error).slice(0, 160)}`);
      return { saved: false, reason: "download_failed" };
    }
    if (bytes.length > settings.maxFileSizeBytes) {
      return { saved: false, reason: "too_large" };
    }
    const image = detectImage(bytes);
    if (!image) return { saved: false, reason: "unsupported_type" };

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const knownBySha = this.#isKnown(sourceKey, sha256);
    if (knownBySha) {
      return { saved: false, reason: "duplicate" };
    }

    let review;
    try {
      review = await this.#classify(bytes, image.mime, config, settings, scope);
    } catch (error) {
      this.logger?.warn?.(`[stickers] 审核失败：${String(error?.message ?? error).slice(0, 160)}`);
      return { saved: false, reason: "classifier_failed" };
    }

    // 分类是已付费结果；写入标签/拒绝记录前必须再过提交与学习门。
    // debug、已关闭的 scope 或来源失效时只丢弃本地结果，不追溯已发生费用。
    if (scope) {
      const allowed = await this.#allowStickerCommit(scope);
      if (!allowed.ok) return { saved: false, reason: allowed.reason };
    }

    if (!review.save) {
      this.#reject(sourceKey, sha256, review.reason);
      await this.#saveRejected();
      return { saved: false, reason: review.reason };
    }

    const id = `st_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const fileName = `${id}.${image.ext}`;
    const routeId =
      typeof provenance?.access?.routeId === "string" && provenance.access.routeId
        ? provenance.access.routeId
        : null;
    const sourceKeys = [
      ...new Set(
        (Array.isArray(provenance?.sourceKeys) ? provenance.sourceKeys : [])
          .map((key) => String(key ?? "").trim())
          .filter(Boolean),
      ),
    ];
    const sourceEventIds = [
      ...new Set(
        (Array.isArray(provenance?.sourceEventIds) ? provenance.sourceEventIds : [])
          .map((id) => String(id ?? "").trim())
          .filter(Boolean),
      ),
    ];
    const entry = {
      id,
      file: fileName,
      sha256,
      sourceKey,
      visibility: routeId ? "route" : "unknown",
      routeId,
      sourceKeys,
      sourceEventIds,
      summary: review.summary,
      tags: review.tags,
      category: review.category,
      cuteness: review.cuteness,
      interestingness: review.interestingness,
      createdAt: this.#nowIso(),
      lastUsedAt: null,
      useCount: 0,
      size: bytes.length,
    };
    try {
      await writeFile(path.join(this.filesDir, fileName), bytes, {
        mode: 0o600,
        flag: "wx",
      });
      this.index.items.push(entry);
      await this.#saveIndex();
    } catch (error) {
      this.logger?.warn?.(`[stickers] 保存失败：${String(error?.message ?? error).slice(0, 160)}`);
      try {
        await rm(path.join(this.filesDir, fileName), { force: true });
      } catch {
        // Ignore cleanup failures.
      }
      return { saved: false, reason: "save_failed" };
    }
    this.logger?.info?.(`[stickers] 已收藏表情：${entry.summary}`);
    return { saved: true, id: entry.id };
  }

  #isKnown(sourceKey, sha256) {
    if (sourceKey && this.index.items.some((item) => item.sourceKey === sourceKey)) {
      return true;
    }
    if (sha256 && this.index.items.some((item) => item.sha256 === sha256)) {
      return true;
    }
    if (sourceKey && this.rejected.items.some((item) => item.sourceKey === sourceKey)) {
      return true;
    }
    if (sha256 && this.rejected.items.some((item) => item.sha256 === sha256)) {
      return true;
    }
    return false;
  }

  #reject(sourceKey, sha256, reason) {
    this.rejected.items.push({
      sourceKey: sourceKey ?? null,
      sha256: sha256 ?? null,
      reason: String(reason ?? "rejected").slice(0, 80),
      at: this.#nowIso(),
    });
    this.rejected.items = this.rejected.items.slice(-MAX_REJECTED);
  }

  async #classify(bytes, mime, config, settings, scope = null) {
    const personaSnapshot = await loadPersonaSnapshot({
      config,
      warn: (message) => this.logger?.warn?.(message),
    });
    const persona = String(personaSnapshot.name ?? "").trim();
    const systemPrompt = [
      `你是「${persona}」的表情包收藏评审。`,
      `${persona}喜欢可爱、软萌、温柔、治愈、日常、猫猫/小动物、动漫风和轻微搞笑的表情包。`,
      "你的任务是判断用户发来的这张表情包是否值得永久收藏，标准要克制。",
      "",
      "优先收藏：可爱、软萌、温暖、治愈，并且符合人设。",
      "非可爱类只有“特别有意思”才收藏，标准非常严格：独特、自然、有梗、不冒犯，interestingness 必须很高。",
      "一律不收藏：色情或擦边、暴力血腥、恐怖恶心、政治、仇恨歧视、广告或二维码、截图或文字很多、真人隐私、低清模糊、无意义。",
      "",
      "只返回一个 JSON 对象，不要使用 Markdown 代码块，不要输出其他文字：",
      '{"safe":true,"category":"cute|interesting|none","cuteness":0.0,"interestingness":0.0,"summary":"一句中文描述画面","tags":["可爱","猫猫"],"reason":"简短理由"}',
      "summary 不超过 80 字，tags 为 2-6 个中文关键词。",
    ].join("\n");

    const chat = scope ? scope.chat : this.chat;
    if (scope && typeof chat !== "function") {
      throw new TypeError("stage3 scope.chat 不可用");
    }
    const reply = await chat({
      config: { ...config.ai, temperature: 0.2 },
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: "判断这张表情包是否值得收藏。" },
      ],
      imageUrls: [`data:${mime};base64,${bytes.toString("base64")}`],
      timeoutMs: 25_000,
      fetchImpl: this.fetchImpl,
    });

    const parsed = parseJsonObject(reply?.content ?? "");
    if (!parsed) {
      return {
        save: false,
        reason: "invalid_classifier",
        summary: "一张表情包",
        tags: [],
        category: "none",
        cuteness: 0,
        interestingness: 0,
      };
    }

    const safe = parsed.safe === true;
    const category = ["cute", "interesting", "none"].includes(parsed.category)
      ? parsed.category
      : "none";
    const cuteness = clamp01(parsed.cuteness ?? parsed.score);
    const interestingness = clamp01(parsed.interestingness);
    const summary = normalizeSummary(parsed.summary, "一张表情包");
    const tags = normalizeTags(parsed.tags);
    const save =
      safe &&
      ((category === "cute" && cuteness >= settings.minCuteScore) ||
        (category === "interesting" && interestingness >= settings.minInterestingScore));

    return {
      save,
      category,
      cuteness,
      interestingness,
      summary,
      tags: tags.length ? tags : category === "cute" ? ["可爱"] : ["表情包"],
      reason: save
        ? "saved"
        : safe
          ? "below_threshold"
          : "unsafe",
    };
  }

  async claim({
    conversationKey,
    explicit = false,
    force = false,
    allowFallback = false,
    mood,
    id,
    config,
    access = null,
  }) {
    await this.init();
    return this.#serialize(() =>
      this.#claimNow({
        conversationKey,
        explicit,
        force,
        allowFallback,
        mood,
        id,
        config,
        access,
      }),
    );
  }

  #deny(reason, message, extra = {}) {
    this.logger?.debug?.(`[stickers] 未发送：${reason}`);
    return { ok: false, reason, message, ...extra };
  }

  async #claimNow({
    conversationKey,
    explicit,
    force,
    allowFallback,
    mood,
    id,
    config,
    access = null,
  }) {
    const settings = this.#config(config);
    if (!settings.enabled) return this.#deny("disabled", "表情库已关闭");
    const items = await this.#visibleItems(access);
    if (!items.length) return this.#deny("empty", "表情库还是空的");
    if (config?.policy?.paused) return this.#deny("paused", "当前已暂停");

    const usage = this.#conversationUsage(conversationKey);

    let entry = this.#select(items, { id, mood });
    if (!entry && (explicit || force || allowFallback)) {
      entry = this.#select(items, {});
    }
    if (!entry) {
      return this.#deny("no_match", "没有找到合适的表情", {
        tags: (await this.allTags({ access })).tags,
      });
    }

    let bytes;
    let mime;
    const fullPath = path.resolve(this.filesDir, entry.file);
    if (!fullPath.startsWith(`${this.filesDir}${path.sep}`)) {
      return this.#deny("invalid_file", "表情文件路径无效");
    }
    try {
      bytes = await readFile(fullPath);
    } catch {
      return this.#deny("missing_file", "表情文件不存在");
    }
    mime = mimeForFile(entry.file);

    entry.useCount = Number(entry.useCount ?? 0) + 1;
    entry.lastUsedAt = this.#nowIso();
    usage.sent = [...usage.sent, entry.lastUsedAt].slice(-MAX_SENT_HISTORY);
    usage.lastStickerAt = entry.lastUsedAt;
    this.usage.conversations[conversationKey] = usage;
    await Promise.allSettled([this.#saveIndex(), this.#saveUsage()]);

    // resource 是阶段 5 发送/表达计划使用的可信引用；它只描述这张已被
    // #visibleItems(access) 过滤过的表情，不是新的资源事实库。
    const visibility = entry.visibility === "public" ? "public" : "route";
    return {
      ok: true,
      entry: {
        id: entry.id,
        summary: entry.summary,
        tags: Array.isArray(entry.tags) ? [...entry.tags] : [],
      },
      resource: {
        kind: "sticker",
        id: entry.id,
        visibility,
        routeId: visibility === "route" ? entry.routeId ?? null : null,
        sourceKeys: Array.isArray(entry.sourceKeys) ? [...entry.sourceKeys] : [],
      },
      dataUrl: `data:${mime};base64,${bytes.toString("base64")}`,
    };
  }

  #select(items, { id, mood }) {
    if (id) {
      const wanted = String(id).trim();
      return items.find((item) => item.id === wanted) ?? null;
    }

    const query = String(mood ?? "").trim().toLowerCase();
    if (query) {
      const scored = items
        .map((item) => {
          const tags = (Array.isArray(item.tags) ? item.tags : []).map((tag) =>
            String(tag).toLowerCase(),
          );
          const summary = String(item.summary ?? "").toLowerCase();
          let score = 0;
          if (tags.includes(query)) score += 6;
          if (tags.some((tag) => tag.includes(query) || query.includes(tag))) score += 3;
          if (summary.includes(query)) score += 2;
          if (item.category === "cute") score += 0.5;
          score -= Math.min(2, Number(item.useCount ?? 0) * 0.05);
          return { item, score };
        })
        .filter((entry) => entry.score > 0)
        .sort(
          (a, b) =>
            b.score - a.score ||
            Number(a.item.useCount ?? 0) - Number(b.item.useCount ?? 0) ||
            this.random() - 0.5,
        );
      return scored[0]?.item ?? null;
    }

    const weights = items.map((item) => {
      const useCount = Number(item.useCount ?? 0);
      return Math.max(0.2, (item.category === "cute" ? 1.6 : 1) / (useCount + 1));
    });
    const total = weights.reduce((sum, value) => sum + value, 0);
    let target = this.random() * total;
    for (let index = 0; index < items.length; index += 1) {
      target -= weights[index];
      if (target <= 0) return items[index];
    }
    return items.at(-1) ?? null;
  }

  #conversationUsage(conversationKey) {
    const existing = this.usage.conversations?.[conversationKey];
    return {
      sent: Array.isArray(existing?.sent)
        ? existing.sent.filter((value) => typeof value === "string")
        : [],
      lastStickerAt:
        typeof existing?.lastStickerAt === "string" ? existing.lastStickerAt : null,
    };
  }

  async #saveIndex() {
    await atomicWriteJson(this.indexPath, this.index);
  }

  async #saveRejected() {
    await atomicWriteJson(this.rejectedPath, this.rejected);
  }

  async #saveUsage() {
    await atomicWriteJson(this.usagePath, this.usage);
  }

  #nowIso() {
    const value = this.now();
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) throw new TypeError("clock returned invalid date");
    return date.toISOString();
  }

  async stop() {
    await this.queue.catch(() => {});
    return this.status();
  }

  status() {
    return {
      count: this.index.items.length,
      rejected: this.rejected.items.length,
      conversations: Object.keys(this.usage.conversations ?? {}).length,
    };
  }
}
