/**
 * 进程内真实账号 owner 锁。
 *
 * 一个真实账号（namespace + botAccountId）在同一进程内最多只有一个活动
 * owner。锁键故意不包含 moduleId / instanceId：模块与实例只是候选连接，
 * 不能通过换模块绕过互斥。锁只覆盖当前进程；它不替代平台侧单点登录。
 */
const owners = new Map();

export function normalizeAccountKey({ namespace = "default", accountId = null } = {}) {
  const ns = String(namespace ?? "default").trim() || "default";
  const account = String(accountId ?? "").trim();
  if (!account) return null;
  return `${ns}:${account}`;
}

/**
 * @param {string} ownerToken 每个 adapter 实例唯一的不可猜测 token
 * @param {{namespace?: string, accountId?: string}} identity
 * @returns {boolean} true 表示已持有（含重复持有）
 */
export function claimAccountOwner(ownerToken, identity = {}) {
  const key = normalizeAccountKey(identity);
  if (!key) return false;
  const token = String(ownerToken ?? "");
  if (!token) return false;
  const current = owners.get(key);
  if (current && current !== token) return false;
  owners.set(key, token);
  return true;
}

export function releaseAccountOwner(ownerToken, identity = {}) {
  const key = normalizeAccountKey(identity);
  if (!key) return;
  if (owners.get(key) === ownerToken) owners.delete(key);
}

export function releaseAllAccountOwners(ownerToken) {
  for (const [key, token] of owners) {
    if (token === ownerToken) owners.delete(key);
  }
}

export function accountOwnerKey(identity = {}) {
  return normalizeAccountKey(identity);
}

export function accountOwnerToken(identity = {}) {
  const key = normalizeAccountKey(identity);
  return key ? owners.get(key) ?? null : null;
}

/** 仅测试/诊断用：返回当前锁键，不含账号明文？调用方自行决定。 */
export function listAccountOwnerKeys() {
  return [...owners.keys()];
}
