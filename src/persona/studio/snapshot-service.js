// 05-PersonaStudio 的统一运行时快照：从唯一权威 persona_packages 读取已发布
// 定义，生成与 loader 兼容的不可变快照，并附带行为倾向（受框架能力门控制）、
// manager 行为覆盖（仅倾向路径）与可选的 T06 演化只读视图。
// 草稿不进入此服务；未发布内容永远不会出现在运行快照里。本服务不发起任何
// 外部请求；能力关闭时倾向权重全为 0，未知项保持未知。
import { fail, ok } from "../../core/contracts.js";
import {
  isPositiveSafeInteger,
  requireNow,
  validateStringField,
} from "../../identity/ownership-common.js";
import { ensureOwnershipSchema } from "../../identity/ownership-schema.js";
import {
  contentDigest,
  validateManagerOverrides,
  validateV2PersonaPackage,
  v2ToLegacyFields,
} from "./package-format.js";
import { ensureStudioSchema } from "./schema.js";
import { computeBehaviorTendencies } from "./tendencies.js";

function deepFreeze(value) {
  if (value === null || typeof value !== "object") return value;
  if (!Object.isFrozen(value)) {
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
    Object.freeze(value);
  }
  return value;
}

function parseBody(row) {
  try {
    return JSON.parse(row.body_json);
  } catch {
    return null;
  }
}

export class PersonaSnapshotService {
  #storage;
  #now;
  #evolutionService;

  constructor(storage, { now = Date.now, evolutionService = null } = {}) {
    if (
      !storage ||
      !storage.main ||
      typeof storage.withWriteBarrier !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("storage 必须是已初始化的 SqliteStorage");
    }
    if (typeof now !== "function") {
      throw new TypeError("now 必须是返回 UTC 毫秒的函数");
    }
    if (
      evolutionService !== null &&
      typeof evolutionService.current !== "function"
    ) {
      throw new TypeError("evolutionService 必须提供 current(personaId, packageRev) 接口");
    }
    this.#storage = storage;
    this.#now = now;
    this.#evolutionService = evolutionService;
    ensureOwnershipSchema(storage);
    ensureStudioSchema(storage);
  }

  /**
   * 生成某人格指定修订（默认当前 active_package_rev）的运行时快照。
   * options.managerOverrides 只接受 behavior.* 倾向覆盖；
   * options.gates 是框架能力门（默认全部关闭，倾向权重为 0）。
   */
  async current(personaId, options = {}) {
    const idError = validateStringField(personaId, "personaId", "INVALID_SNAPSHOT");
    if (idError) return idError;
    if (options === null || typeof options !== "object" || Array.isArray(options)) {
      return fail("INVALID_SNAPSHOT", "options 必须是对象");
    }
    const { packageRev = null, managerOverrides, gates } = options;
    if (packageRev !== null && !isPositiveSafeInteger(packageRev)) {
      return fail("INVALID_SNAPSHOT", "packageRev 必须是正整数或 null");
    }
    const overridesChecked = validateManagerOverrides(managerOverrides);
    if (!overridesChecked.ok) {
      return fail("INVALID_MANAGER_OVERRIDE", overridesChecked.error);
    }
    const now = requireNow(this.#now);
    const db = this.#storage.main;
    const persona = db
      .prepare(
        "SELECT id, display_name, active_package_rev, state FROM personas WHERE id = ?",
      )
      .get(personaId);
    if (!persona) return fail("PERSONA_NOT_FOUND", "人格不存在");
    const rev = packageRev ?? persona.active_package_rev;
    const row = db
      .prepare(
        `SELECT persona_id, rev, package_id, schema_version, body_json,
                content_hash, created_at
           FROM persona_packages WHERE persona_id = ? AND rev = ?`,
      )
      .get(personaId, rev);
    if (!row) return fail("PERSONA_PACKAGE_NOT_FOUND", "人格包版本不存在");
    const body = parseBody(row);
    if (!body) return fail("PERSONA_PACKAGE_INVALID", "人格包正文不是合法 JSON");
    const checked = validateV2PersonaPackage(body, {
      label: "人格包",
      strictUnknown: true,
    });
    if (!checked.ok) return checked;
    const pkg = checked.value;
    if (pkg.revision !== row.rev) {
      return fail(
        "PERSONA_PACKAGE_INVALID",
        `人格包 revision ${pkg.revision} 与存储修订 ${row.rev} 不一致`,
      );
    }
    const legacy = v2ToLegacyFields(pkg);
    const tendencies = computeBehaviorTendencies(pkg.behavior, {
      managerOverrides: overridesChecked.value,
      gates,
    });

    let evolution = { available: false, reason: "not-configured" };
    if (this.#evolutionService) {
      try {
        const current = this.#evolutionService.current(personaId, String(rev));
        if (current && current.ok) {
          evolution = {
            available: true,
            packageRev: rev,
            generatedAt: current.value.generatedAt ?? null,
            traits: current.value.traits ?? {},
          };
        } else {
          evolution = {
            available: false,
            reason: current?.code ?? "EVOLUTION_UNAVAILABLE",
          };
        }
      } catch {
        evolution = { available: false, reason: "EVOLUTION_UNAVAILABLE" };
      }
    }

    const snapshot = deepFreeze({
      personaId: persona.id,
      packageRev: row.rev,
      packageId: pkg.packageId,
      schemaVersion: pkg.schemaVersion,
      language: pkg.language,
      displayName: pkg.displayName,
      sections: pkg.sections,
      behavior: pkg.behavior,
      systemPrompt: legacy.systemPrompt,
      preferences: legacy.preferences,
      opinions: legacy.opinions,
      firstContactTemplates: legacy.firstContactTemplates,
      goodnightTemplates: legacy.goodnightTemplates,
      system: {
        personaName: pkg.displayName,
        systemPrompt: legacy.systemPrompt,
      },
      fieldDigest: contentDigest(pkg),
      contentHash: row.content_hash,
      tendencies,
      evolution,
      generatedAt: now,
    });
    return ok(snapshot);
  }
}
