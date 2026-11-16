/**
 * 静态 Bridge 模块注册表。
 *
 * 这里只登记代码里真实存在、已声明的 profile；不是插件市场，也不扫描
 * 文件系统。未实现的后端保留 unknown 占位，禁止当作 NapCat 启动。
 */
import { MODULE_IDS } from "./contract.js";
import { napcatProfile } from "./napcat.js";
import { lagrangeProfile, luckylilliaProfile } from "./placeholders.js";

export const DEFAULT_MODULE_ID = MODULE_IDS.NAPCAT;

const DEFINITIONS = Object.freeze({
  [MODULE_IDS.NAPCAT]: Object.freeze({
    moduleId: MODULE_IDS.NAPCAT,
    label: "NapCat",
    implemented: true,
    legacy: true,
    transport: Object.freeze({ mode: "forward-ws" }),
    accountVerification: "readonly",
    evidence: Object.freeze({
      backendVersion: null,
      source: "legacy config.onebot / src/adapters/onebot.js",
      verification: "synthetic_not_real",
    }),
    note: "P1 过渡实现：旧 config.onebot 投影为唯一活动实例，行为保持。",
    createProfile: () => napcatProfile,
  }),
  [MODULE_IDS.LUCKYLILLIA]: Object.freeze({
    moduleId: MODULE_IDS.LUCKYLILLIA,
    label: "LLBot",
    implemented: false,
    legacy: false,
    transport: Object.freeze({ mode: "unknown" }),
    accountVerification: "required",
    evidence: Object.freeze({
      backendVersion: null,
      source: "docs/BRIDGE-DEVELOPMENT.md 外部索引摘要（正文未取）",
      verification: "unverified",
    }),
    note: "P1 仅 unknown 占位；连接/发送/扩展动作均未实现。",
    createProfile: () => luckylilliaProfile,
  }),
  [MODULE_IDS.LAGRANGE]: Object.freeze({
    moduleId: MODULE_IDS.LAGRANGE,
    label: "Lagrange.OneBot",
    implemented: false,
    legacy: false,
    transport: Object.freeze({ mode: "unknown" }),
    accountVerification: "required",
    evidence: Object.freeze({
      backendVersion: null,
      source: "docs/BRIDGE-DEVELOPMENT.md 外部索引摘要（正文未取）",
      verification: "unverified",
    }),
    note: "P1 仅 unknown 占位；未锁定上游版本与 WS 配置。",
    createProfile: () => lagrangeProfile,
  }),
});

function describe(definition) {
  return Object.freeze({
    moduleId: definition.moduleId,
    label: definition.label,
    implemented: definition.implemented,
    legacy: definition.legacy,
    transport: Object.freeze({ ...definition.transport }),
    accountVerification: definition.accountVerification,
    evidence: Object.freeze({ ...definition.evidence }),
    note: definition.note,
    capabilities: definition.createProfile().capabilities(),
  });
}

/** 公开描述；未知 moduleId 返回 null，不抛错也不自动降级到 NapCat。 */
export function getBridgeModule(moduleId) {
  const definition = DEFINITIONS[String(moduleId)];
  return definition ? describe(definition) : null;
}

export function listBridgeModules() {
  return Object.freeze(
    [MODULE_IDS.NAPCAT, MODULE_IDS.LUCKYLILLIA, MODULE_IDS.LAGRANGE].map((moduleId) =>
      describe(DEFINITIONS[moduleId]),
    ),
  );
}

/** 内部/测试入口：取得该模块的静态 profile（占位模块也有 unknown profile）。 */
export function createBridgeProfileFor(moduleId) {
  const definition = DEFINITIONS[String(moduleId)];
  if (!definition) throw new TypeError(`未知 Bridge moduleId：${moduleId}`);
  return definition.createProfile();
}
