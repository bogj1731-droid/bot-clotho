import { OneBotAdapter } from "../../adapters/onebot.js";

/**
 * Clotho v2 内置 OneBot 模块运行时：只包装既有 OneBotAdapter，
 * 不复制协议、不持有账本/历史/Gateway 状态。
 *
 * 每个模块实例对应且仅对应一个 OneBotAdapter；连接生命周期由
 * BridgeModuleManager 驱动（start/stop/epoch）。适配器收到的原始事件通过
 * host.emit 交给上层（Ingress 入口），事件适配器对象随事件一起传递，避免
 * 上层为路由再建立第二套连接。
 */
export function createOneBotModuleRuntime({
  moduleId = "onebot11",
  platform = "onebot",
  createAdapter = null,
  capabilitySource = null,
} = {}) {
  const makeAdapter =
    typeof createAdapter === "function"
      ? createAdapter
      : (options) => new OneBotAdapter(options);

  return {
    initialize() {
      // 无模块级资源；所有连接都随实例创建/释放。
    },

    dispose() {},

    async createInstance({ instanceId, config = {}, epoch = 0, host }) {
      const url = String(config.url ?? "").trim();
      const accountId = String(config.accountId ?? "").trim();
      if (!url) {
        const error = new Error("OneBot 模块实例缺少 url");
        error.code = "INSTANCE_CONFIG_INVALID";
        throw error;
      }
      const namespace =
        typeof config.namespace === "string" && config.namespace.trim()
          ? config.namespace.trim()
          : "default";
      const token = typeof config.token === "string" ? config.token : "";
      const timeoutMs = positiveInt(config.timeoutMs, 10_000);
      const maxReconnectAttempts = nonNegativeInt(
        config.maxReconnectAttempts,
        8,
      );
      const logger =
        host?.moduleId && host?.log
          ? {
              debug: (...args) => host.log("debug", ...args),
              info: (...args) => host.log("info", ...args),
              warn: (...args) => host.log("warn", ...args),
              error: (...args) => host.log("error", ...args),
            }
          : console;

      let adapter = null;
      const accountList = () => {
        if (!adapter) return [];
        const status = adapter.status();
        if (!status?.ready) return [];
        const observed = adapter.observedAccountId;
        if (!observed) return [];
        return [{ accountId: String(observed), platform, namespace }];
      };
      const reportState = () => {
        if (!adapter) return;
        const status = adapter.status();
        host.reportStatus({
          state: status.state,
          error:
            status.state === "error" || status.state === "fatal"
              ? status.lastError ?? {
                  code: "ONEBOT_CONNECTION_ERROR",
                  message: "OneBot 连接状态异常",
                }
              : null,
        });
        host.reportAccounts(accountList());
        host.emit({ kind: "adapter-status", status, adapter });
      };

      adapter = makeAdapter({
        getConfig: () => ({ policy: {} }),
        logger,
        moduleId,
        instanceId,
        instanceConfig: () => ({
          enabled: true,
          transport: { url, token },
          timeoutMs,
          maxReconnectAttempts,
          namespace,
          verification: {
            required: true,
            expectedAccountId: accountId || null,
          },
          policy: {},
        }),
        onStateChange: () => {
          reportState();
        },
        ...(typeof capabilitySource === "function"
          ? { profile: capabilitySource() }
          : {}),
      });

      if (typeof adapter.setFriendRequestHandler === "function") {
        adapter.setFriendRequestHandler((fact) => {
          host.emit({ kind: "friend-request", fact, adapter });
        });
      }

      return {
        epoch,
        async start() {
          await adapter.start((legacyEvent) => {
            host.emit({ kind: "legacy-event", legacyEvent, adapter });
          });
          reportState();
        },
        async stop() {
          await adapter.stop();
          host.reportAccounts([]);
          host.emit({
            kind: "adapter-status",
            status: adapter.status(),
            adapter,
          });
        },
        getStatus() {
          return adapter.status();
        },
        getCapabilities() {
          const table =
            typeof adapter.capabilities === "function"
              ? adapter.capabilities()
              : null;
          if (!table || typeof table !== "object") return [];
          const names = [];
          for (const [key, value] of Object.entries(table)) {
            if (value && value.support === "supported") names.push(key);
          }
          return names.sort().slice(0, 100);
        },
        async getAccounts() {
          return accountList();
        },
        // 配置修改需要重建适配器/重新握手验证，由 manager 走实例重启流程。
        async updateConfig() {
          return "restart_required";
        },
      };
    },
  };
}

function positiveInt(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : fallback;
}

function nonNegativeInt(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : fallback;
}
