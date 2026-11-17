export const BRIDGE_MODULE_IDS = Object.freeze(["napcat", "luckylillia", "lagrange"]);
export const BRIDGE_MODULE_LABELS = Object.freeze({
  napcat: "NapCat",
  luckylillia: "LLBot",
  lagrange: "Lagrange.OneBot",
});
const CAPABILITY_LABELS = Object.freeze({
  text: "文本",
  image: "图片",
  history: "历史消息",
  qzone: "QQ 空间",
  friendRequests: "好友请求",
  typing: "输入状态",
  recall: "撤回",
  poke: "戳一戳",
  reaction: "表态",
  like: "点赞",
});
const SUPPORT_LABELS = Object.freeze({
  supported: "声明支持",
  unsupported: "明确不支持",
  unknown: "未知",
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function textValue(value) {
  return value === null || value === undefined ? "" : String(value);
}

function trimOr(value, fallback = "") {
  const text = textValue(value).trim();
  return text || fallback;
}

/**
 * Secrets are write-only in the console. A masked value that was accidentally
 * copied back into an input must never be persisted as the real token.
 */
export function normalizeBridgeSecretInput(value) {
  const text = textValue(value).trim();
  if (!text) return "";
  if (text === "[redacted]" || text === "<redacted>") return "";
  if (/^[*•·\s]+$/.test(text)) return "";
  return text;
}

export function defaultBridgeInstanceDraft(seed = 1) {
  return {
    baseInstanceId: "",
    instanceId: `bridge-${seed}`,
    moduleId: "luckylillia",
    enabled: false,
    namespace: "default",
    url: "",
    token: "",
    expectedAccountId: "",
  };
}

export function bridgeDraftFromConfig(instance) {
  const item = isPlainObject(instance) ? instance : {};
  const transport = isPlainObject(item.transport) ? item.transport : {};
  const accountBinding = isPlainObject(item.accountBinding) ? item.accountBinding : {};
  const verification = isPlainObject(item.verification) ? item.verification : {};
  const instanceId = trimOr(item.instanceId);
  return {
    baseInstanceId: instanceId,
    instanceId,
    moduleId: BRIDGE_MODULE_IDS.includes(item.moduleId) ? item.moduleId : "luckylillia",
    enabled: item.enabled === true,
    namespace: trimOr(item.namespace, "default"),
    url: trimOr(transport.url),
    token: "",
    expectedAccountId: trimOr(
      verification.expectedAccountId ?? accountBinding.botAccountId,
    ),
  };
}

export function bridgeInstanceDraftsFromConfig(bridges) {
  const instances = Array.isArray(bridges?.instances) ? bridges.instances : [];
  return instances.map(bridgeDraftFromConfig);
}

/**
 * Build the canonical instance array for a settings PATCH. Hidden fields that
 * the compact UI does not edit are preserved from the baseline instance by
 * instanceId (not by object identity), so a rename keeps timeout/reconnect
 * values without ever echoing a token.
 */
export function bridgeInstancesPatch(drafts, baselineInstances = []) {
  const baseline = Array.isArray(baselineInstances) ? baselineInstances : [];
  const byId = new Map();
  for (const item of baseline) {
    if (!isPlainObject(item)) continue;
    const instanceId = trimOr(item.instanceId);
    if (instanceId) byId.set(instanceId, item);
  }
  return (Array.isArray(drafts) ? drafts : []).map((draft) => {
    const item = isPlainObject(draft) ? draft : {};
    const baseId = trimOr(item.baseInstanceId) || trimOr(item.instanceId);
    const prior = baseId ? byId.get(baseId) : null;
    const expectedAccountId = trimOr(item.expectedAccountId);
    const instance = {
      instanceId: trimOr(item.instanceId),
      moduleId: BRIDGE_MODULE_IDS.includes(item.moduleId)
        ? item.moduleId
        : "luckylillia",
      enabled: item.enabled === true,
      namespace: trimOr(item.namespace, "default"),
      transport: {
        mode: "forward-ws",
        url: trimOr(item.url),
        token: normalizeBridgeSecretInput(item.token),
      },
      accountBinding: { botAccountId: expectedAccountId },
      verification: {
        required: true,
        mode: trimOr(prior?.verification?.mode, "readonly"),
        expectedAccountId,
      },
    };
    if (prior && prior.timeoutMs !== undefined) instance.timeoutMs = prior.timeoutMs;
    if (prior && prior.maxReconnectAttempts !== undefined) {
      instance.maxReconnectAttempts = prior.maxReconnectAttempts;
    }
    if (prior && Array.isArray(prior.botUserIds)) {
      instance.botUserIds = [...prior.botUserIds];
    }
    return instance;
  });
}

export function bridgeConfigPatch(
  bridges = {},
  drafts = [],
  baselineInstances = [],
) {
  const source = isPlainObject(bridges) ? bridges : {};
  return {
    mode: source.mode === "managed" ? "managed" : "legacy",
    qzoneInstanceId: trimOr(source.qzoneInstanceId),
    instances: bridgeInstancesPatch(drafts, baselineInstances),
  };
}

/**
 * Canonical baseline used for diffing. Without this, the token-stripped
 * public config would look different on every save and bump the CAS version
 * for no user edit.
 */
export function bridgeBaselineConfig(bridges = {}) {
  const source = isPlainObject(bridges) ? bridges : {};
  return bridgeConfigPatch(
    source,
    bridgeInstanceDraftsFromConfig(source),
    Array.isArray(source.instances) ? source.instances : [],
  );
}

export function capabilitySummary(capabilities) {
  if (!isPlainObject(capabilities)) return [];
  return Object.entries(capabilities)
    .filter(([, value]) => isPlainObject(value) && typeof value.support === "string")
    .map(([key, value]) => {
      const support = ["supported", "unsupported", "unknown"].includes(
        value.support,
      )
        ? value.support
        : "unknown";
      const label = trimOr(value.label, CAPABILITY_LABELS[key] ?? key);
      const reason = trimOr(value.reason);
      const evidence = isPlainObject(value.evidence) ? value.evidence : {};
      const verification = trimOr(evidence.verification, "unknown");
      const version =
        evidence.backendVersion === null || evidence.backendVersion === undefined
          ? "版本未知"
          : textValue(evidence.backendVersion);
      return {
        key,
        label,
        support,
        supportLabel: SUPPORT_LABELS[support],
        reason,
        evidenceText: `${version} · ${verification}`,
        line: `${label}：${SUPPORT_LABELS[support]}${reason ? `（${reason}）` : ""}`,
      };
    });
}

export function bridgeModuleView(module) {
  const item = isPlainObject(module) ? module : {};
  const evidence = isPlainObject(item.evidence) ? item.evidence : {};
  const verification = trimOr(evidence.verification, "unknown");
  const version =
    evidence.backendVersion === null || evidence.backendVersion === undefined
      ? "版本未知"
      : textValue(evidence.backendVersion);
  return {
    moduleId: trimOr(item.moduleId, "unknown"),
    label: trimOr(
      item.label,
      BRIDGE_MODULE_LABELS[item.moduleId] ?? item.moduleId ?? "未知模块",
    ),
    implemented: item.implemented === true,
    legacy: item.legacy === true,
    note: trimOr(item.note),
    capabilityLines: capabilitySummary(item.capabilities),
    evidenceText: `${version} · ${verification}${
      verification === "synthetic_not_real"
        ? "（合成样本，未接真实后端）"
        : ""
    }`,
  };
}

function statusInstances(status, mode) {
  if (Array.isArray(status.instances)) return status.instances;
  if (isPlainObject(status.instance)) {
    if (mode !== "legacy") return [status.instance];
    return [
      {
        ...status.instance,
        running: status.running,
        ready: status.ready,
        state: status.state,
        transportConnected: status.transportConnected,
        selfId: status.selfId,
        account: status.account,
        connectionGeneration: status.connectionGeneration,
        epoch: status.epoch,
        fenced: status.fenced,
        lastError: status.lastError,
        capabilities: status.capabilities,
        hasToken: status.hasToken,
        url: status.url,
      },
    ];
  }
  return [];
}

function declaredInstances(declared) {
  if (Array.isArray(declared.instances)) return declared.instances;
  if (isPlainObject(declared) && trimOr(declared.instanceId)) return [declared];
  return [];
}

export function bridgeStatusView(payload) {
  const data = isPlainObject(payload) ? payload : {};
  const status = isPlainObject(data.status) ? data.status : {};
  const declared = isPlainObject(data.declared) ? data.declared : {};
  const mode =
    data.mode === "managed" || status.mode === "managed" ? "managed" : "legacy";
  const requiresRestart =
    status.requiresRestart === true || data.requiresRestart === true;
  const configuredMode = trimOr(
    status.configuredMode ?? data.configuredMode,
    mode,
  );
  const declaredList = declaredInstances(declared);
  const modules = (Array.isArray(data.modules) ? data.modules : []).map(
    bridgeModuleView,
  );
  const rows = statusInstances(status, mode).map((instance, index) => {
    const item = isPlainObject(instance) ? instance : {};
    const instanceId = trimOr(item.instanceId);
    const declaredItem =
      declaredList.find((candidate) => trimOr(candidate?.instanceId) === instanceId) ??
      declaredList[index] ??
      null;
    const account = isPlainObject(item.account) ? item.account : {};
    const verification = trimOr(account.verification, "unknown");
    const moduleId = trimOr(
      item.moduleId ?? declaredItem?.moduleId,
      "unknown",
    );
    const capabilities = capabilitySummary(item.capabilities);
    const lastError = isPlainObject(item.lastError) ? item.lastError : null;
    const state = trimOr(item.state, "unknown");
    const generation =
      item.connectionGeneration === null ||
      item.connectionGeneration === undefined
        ? "未知"
        : textValue(item.connectionGeneration);
    const epoch =
      item.epoch === null || item.epoch === undefined
        ? "未知"
        : textValue(item.epoch);
    return {
      instanceId,
      moduleId,
      label: trimOr(
        item.label,
        BRIDGE_MODULE_LABELS[moduleId] ?? moduleId,
      ),
      declaredEnabled:
        item.enabled === true || declaredItem?.enabled === true,
      running: item.running === true,
      ready: item.ready === true,
      owner: item.owner === true,
      state,
      fenced: item.fenced === true,
      transportConnected: item.transportConnected === true,
      selfId: trimOr(item.selfId),
      accountVerification: verification,
      accountVerified: account.verified === true,
      accountMismatch: account.mismatch === true,
      expectedId: trimOr(account.expectedId),
      observedId: trimOr(account.observedId),
      declaredToken:
        item.hasToken === true || declaredItem?.transport?.hasToken === true,
      connectionGeneration: generation,
      epoch,
      errorText: lastError
        ? `${trimOr(lastError.code, "ERROR")}: ${trimOr(lastError.message)}`
        : "",
      capabilityLines: capabilities,
      managementAvailable: mode === "managed" && !requiresRestart,
      actionHint: requiresRestart
        ? `配置已保存为 ${configuredMode} 模式，当前仍以 ${mode} 模式运行；请手动重启服务后生效。`
        : mode !== "managed"
          ? "legacy 模式不提供实例启动/停止/切换。"
          : !declaredItem?.enabled && item.enabled !== true
            ? "未声明启用：先保存启用意图，再显式启动。"
            : !item.ready
              ? "已声明启用，但当前未就绪；启动结果以真实状态为准。"
              : "",
    };
  });
  let note;
  if (data.available === false) {
    note = `Bridge 管理不可用：${trimOr(
      data.reason,
      "服务端未装配 Bridge manager",
    )}。`;
  } else if (requiresRestart) {
    note = `配置已保存为 ${configuredMode} 模式，但当前进程仍以 ${mode} 模式运行；旧模式已停止接收新工作，在途请求按原连接结算或超时，请手动重启服务后生效。`;
  } else if (mode === "managed" && rows.length === 0) {
    note =
      "managed 模式当前没有声明实例：新实例默认关闭；空态不会回落到 legacy OneBot，也不会自动启动账号。";
  } else if (mode === "managed") {
    note =
      "managed 模式：声明、连接、账号核验与 owner 分开显示；启动/停止/切换只按显式操作执行。";
  } else {
    note =
      "legacy 模式：只使用旧 OneBot 配置；启动/停止/切换仅适用于 managed 实例。未知后端版本与能力保持未知。";
  }
  return {
    available: data.available !== false,
    mode,
    configuredMode,
    requiresRestart,
    note,
    globalError: isPlainObject(status.lastError)
      ? `${trimOr(status.lastError.code, "ERROR")}: ${trimOr(
          status.lastError.message,
        )}`
      : "",
    rows,
    modules,
    declared,
  };
}

export function bridgeStatusRows(payload) {
  return bridgeStatusView(payload).rows;
}

export function bridgeActionOutcome(action, payload) {
  const data = isPlainObject(payload) ? payload : {};
  if (action === "switch") {
    const result = isPlainObject(data.result) ? data.result : {};
    if (data.ok !== true || result.status === "failed") {
      const reason = trimOr(result.reason, trimOr(data.reason, "未知原因"));
      const unknown = result.oldInFlightUnknown === true;
      return {
        ok: false,
        level: "error",
        message: `切换未完成：${reason}${
          unknown ? "；旧实例在途结果未知，未重放。" : "。"
        }`,
      };
    }
    if (result.status === "already-owner") {
      return {
        ok: true,
        level: "info",
        message: `实例 ${trimOr(result.instanceId)} 已是当前 owner，无需切换。`,
      };
    }
    if (result.status === "switched") {
      const unknown = result.oldInFlightUnknown === true;
      return {
        ok: true,
        level: unknown ? "warning" : "success",
        message: `已切换 owner 到实例 ${trimOr(result.toInstanceId)}${
          unknown ? "；旧实例在途结果未知，未重放。" : "。"
        }`,
      };
    }
    return {
      ok: false,
      level: "error",
      message: "切换返回了未知状态，未按成功处理。",
    };
  }
  if (action === "start") {
    if (data.ok !== true || data.ready !== true) {
      const error = isPlainObject(data.instance?.lastError)
        ? `（${trimOr(data.instance.lastError.code, "ERROR")}）`
        : "";
      return {
        ok: false,
        level: "error",
        message: `启动请求已返回，但实例未就绪${error}；未视为成功。`,
      };
    }
    return {
      ok: true,
      level: "success",
      message: `实例 ${trimOr(data.instanceId)} 已就绪。`,
    };
  }
  if (action === "stop") {
    if (data.ok !== true || data.running !== false) {
      return {
        ok: false,
        level: "error",
        message: "停止请求已返回，但实例仍在运行；未视为成功。",
      };
    }
    return {
      ok: true,
      level: "success",
      message: `实例 ${trimOr(data.instanceId)} 已停止。`,
    };
  }
  return {
    ok: false,
    level: "error",
    message: "未知的 Bridge 操作，未执行。",
  };
}
