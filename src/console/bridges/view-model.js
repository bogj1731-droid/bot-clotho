import { isPlainObject } from "../../bridges/module-manager/schema.js";

/**
 * Builds a presentation-only bridge console model. Only whitelisted fields are
 * copied: secret values and secret references never enter the console model,
 * and credential fields are reduced to configured/not-configured booleans.
 */
export function buildBridgeConsoleViewModel({ modules = [], accounts = [], selectedModuleId = null } = {}) {
  const safeModules = (Array.isArray(modules) ? modules : []).map((module) => {
    const moduleId = String(module?.moduleId ?? "");
    const instances = (Array.isArray(module?.instances) ? module.instances : []).map((instance) => ({
      instanceId: String(instance?.instanceId ?? ""),
      label: instance?.label ?? "",
      desiredEnabled: instance?.desiredEnabled === true,
      state: instance?.state ?? "stopped",
      configRev: Number.isInteger(instance?.configRev) ? instance.configRev : 0,
      requiresRestart: instance?.requiresRestart === true,
      legacySourceKey: instance?.legacySourceKey ?? null,
      confirmedAccounts: Array.isArray(instance?.confirmedAccounts) ? [...instance.confirmedAccounts] : [],
      credentials: credentialFlags(instance?.credentials),
      settings: isPlainObject(instance?.settings) ? structuredClone(instance.settings) : {},
      accounts: Array.isArray(instance?.accounts) ? instance.accounts.map(safeAccount) : [],
    }));
    const state = module?.state ?? (module?.enabled ? "enabled" : "disabled");
    const enabled = module?.enabled === true || module?.desiredEnabled === true;
    return {
      moduleId,
      name: module?.name ?? moduleId,
      version: module?.version ?? null,
      installedVersion: module?.installedVersion ?? null,
      apiVersion: module?.apiVersion ?? null,
      description: module?.description ?? "",
      sourceKind: module?.sourceKind ?? null,
      installed: module?.installed === true,
      valid: module?.valid !== false,
      compatible: module?.compatible !== false,
      enabled,
      state,
      configRev: Number.isInteger(module?.configRev) ? module.configRev : 0,
      requiresRestart: module?.requiresRestart === true,
      pendingRestart: module?.pendingRestart
        ? { fields: Array.isArray(module.pendingRestart.fields) ? [...module.pendingRestart.fields] : [] }
        : null,
      lastError: module?.lastError ? redactErrorInfo(module.lastError) : null,
      issues: Array.isArray(module?.issues) ? module.issues.map(safeIssue) : [],
      capabilities: Array.isArray(module?.capabilities) ? [...module.capabilities] : [],
      settings: isPlainObject(module?.settings) ? structuredClone(module.settings) : {},
      credentials: credentialFlags(module?.credentials),
      legacySources: Array.isArray(module?.legacySources) ? [...module.legacySources] : [],
      instances,
      previouslyUninstalled: module?.previouslyUninstalled === true,
      actions: moduleActions(module, instances),
    };
  });

  const safeAccounts = (Array.isArray(accounts) ? accounts : []).map(safeAccount);
  const selected = selectedModuleId ? safeModules.find((item) => item.moduleId === selectedModuleId) ?? null : null;

  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    selectedModuleId: selected?.moduleId ?? null,
    modules: safeModules,
    accounts: safeAccounts,
    selectedModule: selected,
    legacyImportAvailable: true,
    notes: [
      "密钥只显示是否已配置，不接受读取明文；修改密钥使用 replace/clear 操作",
      "账号归属以实际报告为准；路由交接只允许其当前 epoch 仍活跃的目标实例",
      "禁用或卸载默认保留模块与实例配置，重新安装/启用后可恢复",
    ],
  };
}

function credentialFlags(credentials) {
  const source = isPlainObject(credentials) ? credentials : {};
  const result = {};
  for (const [key, value] of Object.entries(source)) result[key] = value === true;
  return result;
}

function safeAccount(account) {
  if (!account || typeof account !== "object") return null;
  return {
    accountKey: String(account.accountKey ?? ""),
    ownerInstanceId: account.owner?.instanceId ?? account.ownerInstanceId ?? null,
    ownerEpoch: account.owner?.epoch ?? account.ownerEpoch ?? null,
    hasConflict: account.hasConflict === true || account.conflict === true,
    claimants: Array.isArray(account.claimants)
      ? account.claimants.map((claim) => ({
          instanceId: claim?.instanceId ?? null,
          epoch: claim?.epoch ?? null,
          active: claim?.active === true,
        }))
      : [],
    accountRev: Number.isInteger(account.accountRev) ? account.accountRev : 0,
  };
}

function safeIssue(issue) {
  if (typeof issue === "string") return issue;
  if (!issue || typeof issue !== "object") return String(issue ?? "");
  return {
    code: issue.code ?? "ISSUE",
    message: issue.message ?? "",
    ...(issue.path ? { path: issue.path } : {}),
  };
}

function redactErrorInfo(info) {
  if (typeof info === "string") return { code: "ERROR", message: info };
  return {
    code: info?.code ?? "ERROR",
    message: info?.message ?? "",
    ...(info?.category ? { category: info.category } : {}),
  };
}

function moduleActions(module, instances) {
  const rev = Number.isInteger(module?.configRev) ? module.configRev : 0;
  const enabled = module?.enabled === true || module?.desiredEnabled === true;
  const actions = [];
  if (module?.installed !== false && module?.compatible !== false) {
    actions.push(
      enabled
        ? { id: "disable-module", method: "POST", path: `/api/bridges/${encodeURIComponent(module.moduleId)}/disable`, requiresExpectedRev: rev }
        : { id: "enable-module", method: "POST", path: `/api/bridges/${encodeURIComponent(module.moduleId)}/enable`, requiresExpectedRev: rev },
      { id: "update-module", method: "PATCH", path: `/api/bridges/${encodeURIComponent(module.moduleId)}`, requiresExpectedRev: rev },
      { id: "create-instance", method: "POST", path: `/api/bridges/${encodeURIComponent(module.moduleId)}/instances`, requiresExpectedRev: rev },
      { id: "preview-uninstall", method: "DELETE", path: `/api/bridges/${encodeURIComponent(module.moduleId)}`, requiresConfirm: true },
    );
  }
  for (const instance of instances) {
    actions.push({
      id: "update-instance",
      method: "PATCH",
      path: `/api/bridges/${encodeURIComponent(module.moduleId)}/instances/${encodeURIComponent(instance.instanceId)}`,
      requiresExpectedRev: instance.configRev,
    });
    actions.push({
      id: "delete-instance",
      method: "DELETE",
      path: `/api/bridges/${encodeURIComponent(module.moduleId)}/instances/${encodeURIComponent(instance.instanceId)}`,
      requiresExpectedRev: instance.configRev,
    });
  }
  return actions;
}
