import { BridgeModuleError } from "../../bridges/module-manager/errors.js";
import { isPlainObject } from "../../bridges/module-manager/schema.js";
import { buildBridgeConsoleViewModel } from "./view-model.js";

export { buildBridgeConsoleViewModel } from "./view-model.js";
export {
  BRIDGE_API_PREFIX,
  BRIDGE_CONSOLE_ROUTE_DESCRIPTION,
  createBridgeRoutes,
  routeBridgeApi,
} from "./routes.js";

/**
 * Minimal console controller for bridge modules. It is transport-independent:
 * the HTTP surface is served through `createBridgeRoutes` behind the existing
 * server's auth guard, and this controller only calls the manager's public
 * CAS-checked methods. No method here reads or exposes secret values.
 */
export function createBridgeConsole({ manager } = {}) {
  if (!manager || typeof manager.listModules !== "function") {
    throw new TypeError("createBridgeConsole 需要 BridgeModuleManager 实例");
  }

  async function view(selectedModuleId = null) {
    const [modules, accounts] = await Promise.all([manager.listModules(), manager.listAccounts()]);
    return buildBridgeConsoleViewModel({ modules, accounts, selectedModuleId });
  }

  async function dispatch(action, payload = {}) {
    if (typeof action !== "string" || action.length === 0) {
      throw new BridgeModuleError("VALIDATION_ERROR", "需要 action", { status: 400 });
    }
    const input = isPlainObject(payload) ? payload : {};
    switch (action) {
      case "list":
        return view(input.selectedModuleId ?? null);
      case "enable-module": {
        requireString(input.moduleId, "moduleId");
        return manager.enableModule(input.moduleId, { expectedRev: input.expectedRev });
      }
      case "disable-module": {
        requireString(input.moduleId, "moduleId");
        return manager.disableModule(input.moduleId, { expectedRev: input.expectedRev });
      }
      case "update-module": {
        requireString(input.moduleId, "moduleId");
        const patch = copyPatch(input, ["settings", "secrets", "expectedRev"]);
        return manager.updateModule(input.moduleId, patch);
      }
      case "create-instance": {
        requireString(input.moduleId, "moduleId");
        return manager.createInstance(input.moduleId, input, { expectedRev: input.expectedRev });
      }
      case "update-instance": {
        requireString(input.moduleId, "moduleId");
        requireString(input.instanceId, "instanceId");
        const patch = copyPatch(input, [
          "expectedRev",
          "label",
          "desiredEnabled",
          "settings",
          "secrets",
        ]);
        return manager.updateInstance(input.moduleId, input.instanceId, patch, { expectedRev: input.expectedRev });
      }
      case "delete-instance": {
        requireString(input.moduleId, "moduleId");
        requireString(input.instanceId, "instanceId");
        return manager.deleteInstance(input.moduleId, input.instanceId, { expectedRev: input.expectedRev });
      }
      case "preview-uninstall": {
        requireString(input.moduleId, "moduleId");
        return manager.uninstallModule(input.moduleId, { confirm: false });
      }
      case "uninstall-module": {
        requireString(input.moduleId, "moduleId");
        if (input.confirm !== true) {
          throw new BridgeModuleError("CONFIRMATION_REQUIRED", "卸载需要显式 confirm=true；请先预览", { status: 400 });
        }
        return manager.uninstallModule(input.moduleId, {
          expectedRev: input.expectedRev,
          confirm: true,
          keepConfig: input.keepConfig !== false,
          purgeConfig: input.purgeConfig === true,
        });
      }
      case "preview-legacy-import":
        return manager.previewLegacyImport();
      case "import-legacy": {
        requireString(input.sourceKey, "sourceKey");
        return manager.importLegacy(input.sourceKey, {
          expectedRev: input.expectedRev,
          confirm: input.confirm === true,
          instanceId: input.instanceId,
        });
      }
      case "transfer-account": {
        requireString(input.accountKey, "accountKey");
        requireString(input.toInstanceId, "toInstanceId");
        return manager.transferAccount(input.accountKey, { toInstanceId: input.toInstanceId });
      }
      default:
        throw new BridgeModuleError("UNKNOWN_ACTION", `未知控制台动作 ${action}`, { status: 400 });
    }
  }

  return { view, dispatch };
}

function requireString(value, field) {
  if (typeof value !== "string" || value.length === 0) {
    throw new BridgeModuleError("VALIDATION_ERROR", `需要 ${field}`, { status: 400 });
  }
}

function copyPatch(input, allowedKeys) {
  const patch = {};
  for (const key of allowedKeys) {
    if (input[key] !== undefined) patch[key] = input[key];
  }
  return patch;
}
