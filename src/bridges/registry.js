/**
 * 静态 Bridge 模块注册表。
 *
 * 这里只登记代码里真实存在、已声明的 profile；不是插件市场，也不扫描
 * 文件系统。替代后端从 P2/P3 起注册 OneBot 11 标准 profile，但仍需显式
 * 实例配置才能构造/启动，默认活动实例仍是 legacy NapCat。
 */
import { MODULE_IDS } from "./contract.js";
import { LAGRANGE_EVIDENCE, lagrangeProfile } from "./lagrange.js";
import { LUCKYLILLIA_EVIDENCE, luckylilliaProfile } from "./luckylillia.js";
import { napcatProfile } from "./napcat.js";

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
    implemented: true,
    legacy: false,
    transport: Object.freeze({ mode: "forward-ws", authentication: "bearer" }),
    accountVerification: "required",
    evidence: Object.freeze({ ...LUCKYLILLIA_EVIDENCE }),
    note: "P2 基础 profile：OneBot 11 标准最小集；上游版本/真实后端未验，必须显式实例配置才能启动。",
    createProfile: () => luckylilliaProfile,
  }),
  [MODULE_IDS.LAGRANGE]: Object.freeze({
    moduleId: MODULE_IDS.LAGRANGE,
    label: "Lagrange.OneBot",
    implemented: true,
    legacy: false,
    transport: Object.freeze({ mode: "forward-ws", authentication: "bearer" }),
    accountVerification: "required",
    evidence: Object.freeze({ ...LAGRANGE_EVIDENCE }),
    note: "P3 基础 profile：对接外部 OneBot 11 服务；WS 配置正文/版本未锁，必须显式实例配置才能启动。",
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

/** 内部/测试入口：取得该模块的静态 profile。 */
export function createBridgeProfileFor(moduleId) {
  const definition = DEFINITIONS[String(moduleId)];
  if (!definition) throw new TypeError(`未知 Bridge moduleId：${moduleId}`);
  return definition.createProfile();
}
