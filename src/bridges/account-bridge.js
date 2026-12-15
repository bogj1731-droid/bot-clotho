import { fail, ok } from "../core/contracts.js";
import { routeKey } from "../core/keys.js";

function clean(value) {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * 把 BridgeModuleManager 上报的平台账号声明映射到 AccountService。
 *
 * 本模块只做一件事：登记/确认平台账号（幂等）。人格绑定只能由
 * AccountService.switchBinding 显式切换，这里绝不写绑定表、绝不加载
 * persona package 或 persona snapshot，也不做“缺省 Alice/汐”的回退。
 */
export function normalizeAccountClaim(input = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return fail("INVALID_ACCOUNT_BRIDGE", "账号声明必须是对象");
  }
  const platform = clean(input.platform);
  const namespace = clean(input.namespace) || "default";
  const nativeId = clean(input.nativeId ?? input.accountId);
  if (!platform || !nativeId) {
    return fail(
      "INVALID_ACCOUNT_BRIDGE",
      "账号声明缺少 platform 或 nativeId",
    );
  }
  const displayName =
    typeof input.displayName === "string" && input.displayName !== ""
      ? input.displayName
      : null;
  const connectionInstanceId =
    typeof input.connectionInstanceId === "string" &&
    input.connectionInstanceId !== ""
      ? input.connectionInstanceId
      : null;
  return ok({
    platform,
    namespace,
    nativeId,
    displayName,
    connectionInstanceId,
  });
}

export function createBridgeAccountBridge({ accountService } = {}) {
  if (
    !accountService ||
    typeof accountService.registerAccount !== "function" ||
    typeof accountService.resolveAccountForRoute !== "function" ||
    typeof accountService.getCurrentBinding !== "function"
  ) {
    throw new TypeError("createBridgeAccountBridge 需要 AccountService");
  }

  async function onAccountClaim(input = {}) {
    const normalized = normalizeAccountClaim(input);
    if (!normalized.ok) return normalized;
    // 仅登记平台账号；幂等由 AccountService 按 (platform,namespace,nativeId)
    // 保证。不更新连接归属、不写绑定、不触碰 persona。
    return accountService.registerAccount(normalized.value);
  }

  async function resolveRouteForBridge(route) {
    const accountResult = await accountService.resolveAccountForRoute(route);
    if (!accountResult.ok) return accountResult;
    const bindingResult = await accountService.getCurrentBinding(
      accountResult.value.accountId,
    );
    if (!bindingResult.ok) return bindingResult;
    const account = accountResult.value;
    const binding = bindingResult.value;
    return ok({
      accountId: account.accountId,
      routeId: routeKey(route),
      platform: account.platform,
      namespace: account.namespace,
      nativeId: account.nativeId,
      bindingRev: binding.bindingRev,
      personaId: binding.personaId,
      bindingActive: binding.active === true,
      // 未加载 persona package/snapshot，因此没有真实 packageRev。
      packageRev: null,
    });
  }

  return { onAccountClaim, resolveRouteForBridge };
}
