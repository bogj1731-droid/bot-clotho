import { lstat, open, readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { redactSecrets } from "../../adapters/shared.js";
import { validateConfigSchema } from "./schema.js";

export const BRIDGES_MODULES_DIR = fileURLToPath(new URL("../", import.meta.url));
export const SUPPORTED_BRIDGE_API_VERSION = 1;
const SINGLE_FILE_SUFFIXES = [".bridge.mjs", ".bridge.js"];
const SKIPPED_DIRECTORIES = new Set(["module-manager", "adapters", "contract-v1", "node_modules"]);
const HEADER_PREFIX = "// clotho-bridge ";
const MAX_HEADER_BYTES = 32 * 1024;

function issue(code, message) {
  return { code, message: redactSecrets(String(message)) };
}

async function isRegularFile(filePath) {
  try {
    return (await lstat(filePath)).isFile();
  } catch {
    return false;
  }
}

function resolveManagedEntry(directory, entry, modulesDir) {
  if (typeof entry !== "string" || !entry.trim()) return { error: "manifest 缺少 entry" };
  if (path.isAbsolute(entry)) return { error: "entry 必须是模块目录内相对路径" };
  const resolved = path.resolve(directory, entry);
  const relative = path.relative(directory, resolved);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    return { error: "entry 解析到模块目录之外" };
  }
  const rootRelative = path.relative(modulesDir, resolved);
  if (rootRelative.startsWith("..") || path.isAbsolute(rootRelative)) {
    return { error: "entry 解析到受管 bridges 根之外" };
  }
  return { entryPath: resolved, entryRelative: relative };
}

function normalizeCompatibility(raw, issues) {
  const result = {};
  if (raw === undefined || raw === null) return result;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    issues.push(issue("compatibility_invalid", "compatibility 必须是对象"));
    return result;
  }
  for (const key of ["minManager", "maxManager"]) {
    const value = raw[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !/^\d+(\.\d+){0,2}$/.test(value)) {
      issues.push(issue("compatibility_invalid", `${key} 必须是形如 1.0.0 的版本字符串`));
      continue;
    }
    result[key] = value;
  }
  return result;
}

function normalizeCapabilities(raw, issues) {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string" || item.length > 80)) {
    issues.push(issue("capabilities_invalid", "capabilities 必须是字符串数组"));
    return [];
  }
  return [...new Set(raw)].sort();
}

function normalizeMetadata(manifest, sourceKind, issues) {
  const rawId = manifest.id ?? manifest.moduleId;
  const moduleId = typeof rawId === "string" ? rawId.trim() : "";
  if (!/^[a-z][a-z0-9-]{1,63}$/.test(moduleId)) {
    issues.push(issue("module_id_invalid", "id 必须是 2–64 位小写字母/数字/连字符"));
  }
  const name =
    typeof manifest.name === "string" && manifest.name.trim()
      ? manifest.name.trim().slice(0, 120)
      : typeof manifest.displayName === "string" && manifest.displayName.trim()
        ? manifest.displayName.trim().slice(0, 120)
        : moduleId;
  const version = typeof manifest.version === "string" ? manifest.version.trim() : "";
  if (!version) issues.push(issue("version_invalid", "缺少 version"));
  let apiVersion = manifest.apiVersion;
  if (!Number.isInteger(apiVersion)) {
    issues.push(issue("api_version_invalid", "apiVersion 必须是整数"));
  }
  const compatibility = normalizeCompatibility(manifest.compatibility, issues);
  const capabilities = normalizeCapabilities(manifest.capabilities, issues);
  const description = typeof manifest.description === "string" ? manifest.description.slice(0, 2000) : "";
  const schemaResult = validateConfigSchema(manifest.configSchema);
  for (const error of schemaResult.errors) {
    issues.push(issue("config_schema_invalid", `${error.path || "configSchema"}: ${error.message}`));
  }
  return {
    moduleId,
    name,
    version,
    apiVersion,
    compatibility,
    capabilities,
    description,
    configSchema: schemaResult.value,
    sourceKind,
  };
}

async function readSingleFileHeader(filePath) {
  const handle = await open(filePath, "r");
  try {
    const buffer = Buffer.alloc(MAX_HEADER_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, MAX_HEADER_BYTES, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    const firstLineEnd = text.indexOf("\n");
    const firstLine = (firstLineEnd === -1 ? text : text.slice(0, firstLineEnd)).replace(/\r$/, "");
    if (!firstLine.startsWith(HEADER_PREFIX)) {
      return { ok: false, error: `第一行必须以 "${HEADER_PREFIX}" 开头` };
    }
    const jsonText = firstLine.slice(HEADER_PREFIX.length).trim();
    if (!jsonText) return { ok: false, error: "缺少元数据 JSON" };
    try {
      const metadata = JSON.parse(jsonText);
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        return { ok: false, error: "元数据 JSON 必须是对象" };
      }
      return { ok: true, metadata };
    } catch {
      return { ok: false, error: "元数据 JSON 无法解析" };
    }
  } finally {
    await handle.close();
  }
}

function descriptorBase({ modulesDir, sourcePath, manifestPath, entryPath, entryRelative, sourceKind, metadata }) {
  const compatibilityErrors = [];
  if (metadata.apiVersion !== SUPPORTED_BRIDGE_API_VERSION) {
    compatibilityErrors.push(
      issue(
        "api_version_incompatible",
        `模块 API 版本 ${String(metadata.apiVersion)} 与宿主版本 ${SUPPORTED_BRIDGE_API_VERSION} 不兼容`,
      ),
    );
  }
  return {
    moduleId: metadata.moduleId,
    name: metadata.name,
    displayName: metadata.name,
    version: metadata.version,
    apiVersion: metadata.apiVersion,
    description: metadata.description,
    capabilities: metadata.capabilities,
    compatibility: metadata.compatibility,
    configSchema: metadata.configSchema,
    sourceKind,
    sourcePath,
    manifestPath,
    entryPath,
    entryRelative,
    modulesDir,
    source: "managed",
    loaded: false,
    valid: true,
    compatible: compatibilityErrors.length === 0,
    issues: [],
    compatibilityErrors,
  };
}

/**
 * Read-only module discovery. Never imports module entry code; scanning only reads
 * manifests or the first metadata line of single-file modules.
 * Supports:
 *   - directory carriers: <modulesDir>/<dir>/{manifest.json, entry}
 *   - single-file carriers: <modulesDir>/<name>.bridge.mjs with
 *     `// clotho-bridge {"id":...}` on the first line.
 */
export async function discoverBridgeModules({ modulesDir = BRIDGES_MODULES_DIR } = {}) {
  const modules = [];
  const issues = [];
  let entries;
  try {
    entries = await readdir(modulesDir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { modules, issues, modulesDir };
    issues.push(issue("modules_dir_unreadable", `无法读取模块目录: ${error?.message ?? error}`));
    return { modules, issues, modulesDir };
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".") || SKIPPED_DIRECTORIES.has(entry.name)) continue;
    if (entry.isFile() && SINGLE_FILE_SUFFIXES.some((suffix) => entry.name.endsWith(suffix))) {
      const sourcePath = path.join(modulesDir, entry.name);
      if (!(await isRegularFile(sourcePath))) continue;
      const moduleIssues = [];
      const header = await readSingleFileHeader(sourcePath).catch((error) => ({
        ok: false,
        error: `无法读取文件头: ${error?.message ?? error}`,
      }));
      if (!header.ok) {
        const fallbackId = entry.name.replace(/\.bridge\.(mjs|js)$/, "");
        modules.push({
          moduleId: fallbackId,
          name: fallbackId,
          displayName: fallbackId,
          version: "",
          apiVersion: null,
          description: "",
          capabilities: [],
          compatibility: {},
          configSchema: { module: {}, instance: {} },
          sourceKind: "single-file",
          sourcePath,
          manifestPath: null,
          entryPath: sourcePath,
          entryRelative: entry.name,
          modulesDir,
          source: "managed",
          loaded: false,
          valid: false,
          compatible: false,
          issues: [issue("header_invalid", header.error)],
          compatibilityErrors: [],
        });
        continue;
      }
      const metadata = normalizeMetadata(header.metadata, "single-file", moduleIssues);
      const descriptor = descriptorBase({
        modulesDir,
        sourcePath,
        manifestPath: null,
        entryPath: sourcePath,
        entryRelative: entry.name,
        sourceKind: "single-file",
        metadata,
      });
      for (const item of moduleIssues) descriptor.issues.push(item);
      descriptor.valid = descriptor.issues.length === 0;
      if (!descriptor.valid) descriptor.compatible = false;
      modules.push(descriptor);
      continue;
    }
    if (!entry.isDirectory()) continue;

    const directory = path.join(modulesDir, entry.name);
    const manifestPath = path.join(directory, "manifest.json");
    const manifestIssues = [];
    let manifest = null;
    try {
      const parsed = JSON.parse(await readFile(manifestPath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        manifestIssues.push(issue("manifest_invalid", "manifest.json 必须是对象"));
      } else {
        manifest = parsed.module && typeof parsed.module === "object" ? { ...parsed, ...parsed.module } : parsed;
      }
    } catch (error) {
      const code = error?.code === "ENOENT" ? "manifest_missing" : "manifest_unreadable";
      manifestIssues.push(
        issue(
          code,
          code === "manifest_missing" ? "缺少 manifest.json" : `无法读取 manifest.json: ${error?.message ?? error}`,
        ),
      );
    }
    if (!manifest) {
      modules.push({
        moduleId: entry.name,
        name: entry.name,
        displayName: entry.name,
        version: "",
        apiVersion: null,
        description: "",
        capabilities: [],
        compatibility: {},
        configSchema: { module: {}, instance: {} },
        sourceKind: "directory",
        sourcePath: directory,
        manifestPath,
        entryPath: path.join(directory, "index.js"),
        entryRelative: "index.js",
        modulesDir,
        source: "managed",
        loaded: false,
        valid: false,
        compatible: false,
        issues: manifestIssues,
        compatibilityErrors: [],
      });
      continue;
    }
    const metadata = normalizeMetadata(manifest, "directory", manifestIssues);
    const resolved = resolveManagedEntry(directory, manifest.entry ?? "index.js", modulesDir);
    if (resolved.error) {
      manifestIssues.push(issue("entry_invalid", resolved.error));
    } else if (!(await isRegularFile(resolved.entryPath))) {
      manifestIssues.push(issue("entry_invalid", "入口文件不存在或不是模块目录内常规文件"));
    }
    const entryPath = resolved.entryPath ?? path.join(directory, "index.js");
    const entryRelative = resolved.entryRelative ?? "index.js";
    const descriptor = descriptorBase({
      modulesDir,
      sourcePath: directory,
      manifestPath,
      entryPath,
      entryRelative,
      sourceKind: "directory",
      metadata,
    });
    for (const item of manifestIssues) descriptor.issues.push(item);
    descriptor.valid = descriptor.issues.length === 0;
    if (!descriptor.valid) descriptor.compatible = false;
    modules.push(descriptor);
  }

  // Same ID declared by multiple carriers: mark every conflicting entry; never pick one silently.
  const groups = new Map();
  for (const descriptor of modules) {
    const list = groups.get(descriptor.moduleId) ?? [];
    list.push(descriptor);
    groups.set(descriptor.moduleId, list);
  }
  for (const [moduleId, list] of groups) {
    if (list.length <= 1) continue;
    for (const descriptor of list) {
      descriptor.issues.push(issue("duplicate_module_id", `模块 ID ${moduleId} 被多个来源同时声明`));
      descriptor.valid = false;
      descriptor.compatible = false;
      descriptor.duplicateCount = list.length;
    }
  }
  modules.sort((a, b) => `${a.moduleId}:${a.entryPath}`.localeCompare(`${b.moduleId}:${b.entryPath}`));
  return { modules, issues, modulesDir };
}

export function moduleCarrierLabel(descriptor) {
  return descriptor.sourceKind === "single-file" ? descriptor.entryRelative : descriptor.sourceKind;
}
