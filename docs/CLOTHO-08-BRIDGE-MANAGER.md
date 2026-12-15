# Clotho v2 · 08 BridgeManager

本文记录 T08 的实现范围、接入方式与真实限制。默认行为仍是 `bridges.controlPlane: "legacy"`，旧 `createBridgeManager`、旧 `/api/bridges` 内联处理器与旧 UI 保持不变。

## 已交付

### 1. 内置 OneBot 模块

- `src/bridges/modules/napcat/`（manifest + index.js）
- `src/bridges/modules/onebot11/`（manifest + index.js）
- `src/bridges/modules/onebot-runtime.js`：两份模块共用的运行时适配器，只包装既有 `OneBotAdapter`，不实现第二套 OneBot 协议、不入账、不绕过 Gateway。
- 生命周期：`initialize / createInstance / start / stop / dispose`；`start` 失败向上抛给管理器处理重试与鉴权失败不重试；`stop` 幂等并撤销已上报账号。
- 状态与账号：通过 `OneBotAdapter` 的 `onStateChange` 回调（可选参数，默认行为不变）同步 `reportStatus` 与经 `verification` 验证的 `observedAccountId`；未验证时不报告账号。
- 事件：适配器收到的每条 legacy 事件通过 `host.emit({ kind: "legacy-event", legacyEvent, adapter })` 上报；好友请求通过 `host.emit({ kind: "friend-request", fact, adapter })` 上报，由 index 注入既有 Ingress/friendRequests 链。
- 配置：实例设置 `url`、`accountId`、`namespace`、`timeoutMs`、`maxReconnectAttempts`；访问令牌为 `secret` 字段，仅写不可回读。验证策略固定 `required: true`（加预期账号），避免未验证账号进入路由。

### 2. 账号桥接

`src/bridges/account-bridge.js`：

- `onAccountClaim(claim)`：把管理器上报的 `{platform, namespace, nativeId/accountId, displayName?, connectionInstanceId, epoch, ...}` 映射到 `AccountService.registerAccount`。相同三元组幂等；不做人格绑定、不调用 `switchBinding`、不直接写任何绑定表。
- `resolveRouteForBridge(route)`：先 `resolveAccountForRoute` 再 `getCurrentBinding`，仅返回 `{accountId, routeId, bindingRev, personaId, packageRev: null, bindingActive}` 元数据；不加载人格快照。账号不存在/未绑定保留 `ACCOUNT_NOT_FOUND` / `BINDING_REQUIRED` 语义，绝不自动落到 Alice 或汐。
- 管理器新增可选构造项 `onAccountClaim`：在账号声明首次出现、所有者变化或转移时回调；`host.reportAccounts` 与 `transferAccount` 现在等待这些回调完成。

### 3. 控制面开关与路由

- `src/config.js`：新增 `bridges.controlPlane`，默认 `"legacy"`，只接受 `"legacy" | "modules"`；旧 `bridges.mode`、旧字段与旧实例配置不变。
- `src/server.js`：可注入 `bridgeModuleManager`；当配置 `controlPlane === "modules"` 时，`/api/bridges` 前缀在原有 `assertRequestBoundary + requireBearer` 之后只交给 `createBridgeRoutes`，不会落入旧内联处理器；未装配管理器时返回 503；`controlPlane === "legacy"` 时完全不启用新路由，旧处理器照旧。
- 模块模式下 `src/index.js` 不再创建旧 `BridgeManager` / `OneBotClientModule` / `QqOfficialModule`，由新 `BridgeModuleManager` 承载已发现的 OneBot 模块生命周期，并以轻量 facade 提供旧代码所需的 `status/canServe/target/qzoneRoute/reconnect/reconcile` 等读取/转发接口；模块事件经每实例 `createLegacyEventSink` 进入既有 Ingress/Route 链。不自动导入旧配置、不自动启用任何模块。
- 若运行中把配置切到 `modules` 而启动时处于 legacy（未装配新管理器），模块路由返回 503 而不是偷偷启用旧处理器；切换控制面需要重启。

### 4. 管理器补充

- `src/bridges/module-manager/manager.js`：`close()` 现在串行收尾：停止所有运行实例、调用模块 `dispose`、清理重试定时器并保留状态文件，而不是只清定时器。
- 账号声明规范化保留 `displayName`（仍不改变旧快照脱敏与账号唯一规则）。

## 真实限制（未完整接管，属于 partial）

1. 仅内置 `napcat` 与 `onebot11` 两份 OneBot 模块。`qq-official` 在 `modules` 控制面下未由 `BridgeModuleManager` 管理，index 中为禁用 facade；没有 QQ 官方适配模块 manifest/runtime。
2. `modules` 模式下 qzone/空间、自主任务、旧代码对 `onebot` 的调用通过 facade 转发到当前活跃模块适配器；该路径未与真实 NapCat/QQ 联调，也未覆盖多实例歧义外的所有旧调用形态（facade 对显式 `target.instanceId` 缺失或歧义会抛错）。
3. 模块 `fence` 处理回调（`setFenceHandler`）在 modules 模式下仅被保存，未接入旧 batcher/fence 流程；`setOwnerChangeHandler` 仅在适配器状态/账号变化时触发。
4. 旧 `bridges.mode: "managed"` 语义未改；`controlPlane` 是独立开关。没有旧配置自动导入，modules 状态默认为空，需要在管理 API 中显式启用模块和创建实例。
5. 管理器默认使用 `MemorySecretStore` 时密钥只在进程内保存，重启后丢失；生产若需要持久化密钥必须注入持久 secret store（本任务未新增）。
6. 未启动真实服务、未连接真实 QQ/NapCat、未验证真实握手/扫码/发送；未运行全量 `npm test` 或 `npm run check`。
7. `resolveRouteForBridge` 返回的 `packageRev` 为 `null`：`AccountService` 当前不暴露人格包修订，且本桥接禁止加载人格快照；该字段只是显式占位，不代表已解析人格包。

## 定向验证

见 `.harness/runs/20261215-clotho-v2-impl/T08/self-test.md` 与 `handoff.md`。
