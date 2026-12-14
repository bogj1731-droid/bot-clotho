# CLOTHO-08 Bridge 模块管理器

本文件描述 T08 落地的 Bridge 模块管理实现：模块发现、兼容性校验、配置与秘密处理、多实例生命周期、账号归属、禁用/卸载保留配置，以及可挂载的管理 API / 控制台视图模块。

## 不变量

- 不改动现有控制台权限：`createBridgeRoutes({ manager, authorize, ... })` 只调用现有服务注入的 `authorize(req)`，不创建第二个监听端口，不自行实现或放宽 Bearer、Host/Origin 校验。
- 不改变 CAS 语义：模块与实例的修改分别使用各自的 `expectedRev`；缺失或过期时返回 `EXPECTED_REV_REQUIRED` / `VERSION_CONFLICT`（HTTP 400 / 409）。
- 秘密只写不读：管理器快照、模块/实例视图、控制台模型和路由响应只返回 `credentials: {field: boolean}` 或秘密引用指针，不返回明文或 `mem:` 引用；明文仅通过秘密存储适配器按引用取值并在调用模块前短暂还原。
- 未知发送回执语义不变：本模块不接管既有 gateway / delivery / 未知回执计费边界；只管理 Bridge 模块与实例配置。
- 未改动 `src/server.js`、既有静态 `src/bridges/manager.js`、`src/bridges/registry.js` 与权限中间件；本实现以独立模块提供，接入服务器需主流程显式挂载路由。

## 模块发现

实现：`src/bridges/module-manager/discovery.js`。

- 受管根目录默认为 `src/bridges/`（可用 `modulesDir` 覆盖），跳过 `module-manager`、`adapters`、`contract-v1`、`node_modules` 等实现目录。
- 两种载体：
  - 目录模块：`<moduleId>/manifest.json` + 清单 `entry` 指向的相对入口文件；入口必须位于模块目录且位于受管根内。
  - 单文件模块：`*.bridge.mjs` / `*.bridge.js`，第一行必须为 `// clotho-bridge <JSON>` 元数据头；发现阶段只读取该头，不导入模块代码。
- 清单字段包括 `id`（2–64 位小写字母/数字/连字符）、`name`、`version`、`apiVersion`、`entry`、`description`、`capabilities`、`configSchema`、`compatibility`。
- 发现结果保留重复模块 ID 和无效项并给出 issue；不因单个坏模块中断扫描。
- 兼容性：当前支持的 Bridge API 版本为 `1`；`compatibility.minManager` / `maxManager` 与管理器版本按 semver 段比较。无效/不兼容模块保持可见但不可启用。

## 配置与秘密

实现：`src/bridges/module-manager/schema.js`、`errors.js`。

- `configSchema` 分为 `module` 与 `instance` 两组；支持 `string`、`number`、`boolean`、`enum`、`string[]`、`secret` 字段及 `default`、`required`、`restart`、`options` 等约束。
- secret 字段只能通过 `secrets` 操作写入：简写字符串视为 `set`，也支持 `{op:"set"|"replace"|"clear", value}`；禁止在普通 `settings` 中出现 secret 明文。
- 配置校验区分全量创建与部分更新，并检查必填秘密是否已配置；`restartAnalysis` 比较旧/新设置和秘密引用，判断热更新是否需要重启（默认 secret 字段需要重启，除非 schema 显式声明 `restart:false`）。
- 状态存储 `state-store.js` 使用串行化的 JSON 原子写（临时文件 + rename），只保存非秘密设置、实例配置与秘密引用指针；默认秘密存储为内存适配器，适配器接口与持久化由上层接入方决定。

## 生命周期与多实例

实现：`src/bridges/module-manager/manager.js`。

- 模块状态：`discovered`、`disabled`、`starting`、`enabled`、`stopping` 以及无效/不兼容/缺失/错误状态；实例状态：`stopped`、`connecting`、`online`、`retrying`、`error`、`stopping`。
- 模块契约：入口导出 `initialize(host)`、`createInstance({ instanceId, config, epoch, host }) → { start, stop, getStatus?, getCapabilities?, getAccounts?, updateConfig? }`、`dispose()`。每个实例启动获得递增的内部 epoch，旧 epoch 的迟到状态/账号报告被忽略。
- 启用模块：校验兼容性与必填秘密，加载模块并初始化；随后按实例 `desiredEnabled` 启动并支持重连退避（默认 2s/5s/15s/30s，认证失败不重试）。停用模块先逐个停止实例，再调用模块 `dispose`；停止失败保持模块处于错误状态以便后续重试。
- 实例操作：创建/更新/删除均校验所属模块与实例 `expectedRev`。热字段调用实例 `updateConfig`；需要重启的字段先停止旧实例、提交新配置并启动新实例；`desiredEnabled=false` 会停止运行中的实例，启用后会重新启动。
- 卸载模块需 `confirm:true` 且基于模块当前 rev；停止/释放失败不会删除文件。默认保留模块/实例配置，记录 `uninstalled` 元数据使重新安装后可恢复；仅当显式同时传 `keepConfig:false` 与 `purgeConfig:true` 才清理模块与实例配置、释放秘密引用并移除账号声明。

## 账号归属

- 模块实例通过 `host.reportAccounts(accounts)` 或 `getAccounts()` 报告账号；账号以 `platform:namespace:accountId` 归一化为 `accountKey`。
- 同一账号可被多个活跃实例声明，`claimants` 逐项保留并标记冲突；首次声明或原 owner 失活且无 owner 时补位，显式 `transferAccount(accountKey, {toInstanceId})` 只允许交接给当前 rev 且 epoch 活跃的声明者。
- 停止实例只释放该实例的声明；删除/清除配置释放该实例全部声明。无声明者的账号记录可暂留为 `ownerInstanceId:null`、`claimants:[]` 的孤儿展示项，不参与路由。

## 遗留配置预览与导入

- `previewLegacyImport()` 只读 `config.onebot` / `config.qq` 的投影预览，不读取真实凭据到快照中；秘密以 `legacy:<source>.<field>` 引用表示。
- `importLegacy(sourceKey, {expectedRev, confirm, instanceId})` 默认只预览；必须显式确认且目标模块已安装、有效、兼容、schema 可映射。导入不自动启用模块，重复导入返回已有实例状态。

## 管理 API 与控制台模块

实现：`src/server/bridge-routes.js` 与 `src/console/bridges/`。

- `routeBridgeApi(manager, {method, pathname, body})` 是纯路由层，返回 `{status, body}`，供测试和无服务器调用复用；错误通过 `BridgeModuleError` 暴露标准 `{ok:false, error:{code,message,details?}}`。
- 路由前缀 `/api/bridges`：模块列表与账号列表、模块详情/更新/删除、模块启用/停用、实例 CRUD 与启停（通过 `PATCH desiredEnabled`）、遗留预览/导入、账号交接。
- `createBridgeRoutes({ manager, authorize, readJsonBody?, sendJson?, maxBodyBytes? })` 返回可挂载的 Node HTTP 处理器（`handler(req, res)`）：非前缀返回 `false`；匹配前缀时先调用注入的 `authorize(req)`，未授权返回 401，绝不绕过既有权限。JSON 读取带内容类型/大小限制；默认 131072 字节；错误消息经统一脱敏。
- 控制台模块 `src/console/bridges/` 提供 `buildBridgeConsoleViewModel()`（仅白名单字段与密钥布尔标记）、`createBridgeConsole({manager})`（`view`/`dispatch` 动作）及路由描述导出；不直接读凭据。

## 定向验证

新增 `test/clotho-08-bridge-manager.test.js`，使用临时模块目录与合成模块，覆盖发现/兼容性、模块与实例 CAS/秘密快照、热更新与重启、停用/卸载保留与清除、账号冲突/交接/旧 epoch、遗留导入确认、路由授权与脱敏、重试退避/认证失败不重试。结果：7/7 通过；相关文件 `node --check` 全部通过。该验证为隔离单测，不代表真实模块、真实账号或正式服务接入已验证。
