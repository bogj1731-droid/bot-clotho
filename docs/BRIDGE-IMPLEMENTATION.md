# Bridge P1 实现与交接

> 状态：P1 已实现并经合成假 socket 验证；P0 外部证据仍不完整，P2/P3 后续已完成
> （见 `docs/BRIDGE-IMPLEMENTATION-P2-P3.md`），P4–P6 未完成。日期：2026-11-16。基线：`cfd34ac81132b4b71085961848ad9762bc8c8bf7`。
> 本文不是真实后端可用证明，也不改变 `docs/BRIDGE-DEVELOPMENT.md` 中批准的范围与阶段出口。
> P2/P3 增量以 `docs/BRIDGE-IMPLEMENTATION-P2-P3.md` 为准；本文 §8 的 P2/P3 待办已被取代，P1 历史内容保留。

## 1. 本阶段做了什么

- 新增 `src/bridges/` 静态边界：能力约定、NapCat 过渡 profile、LLBot/Lagrange unknown 占位、固定 registry、最小 manager。
- 复用唯一 `OneBotAdapter` 的传输/队列/echo/超时/重连/发送门；没有复制 WebSocket，也没有把业务路由、Ingress、Gateway 或账本搬进 Bridge。
- `src/index.js` 由 `createBridgeManager()` 装配唯一 OneBot 客户端；旧 `config.onebot` 不迁移、不改写，只投影为实例配置。
- 账号核验与代次隔离落在 adapter 内部：连接建立不等于账号 ready，旧连接回调不能进入新连接。
- NapCat 的旧扩展声明移入 profile，但默认行为、旧 route/identity/dedupe 键与旧发送 action 保持不变。

## 2. 模块与公开导出

### `src/bridges/contract.js`

- `MODULE_IDS`：`napcat`、`luckylillia`、`lagrange`。
- `SUPPORT`：`supported`、`unsupported`、`unknown`。
- `bridgeCapability({support,action,implementation,label,reason,scopes,evidence,constraints})`：
  `supported` 必须有非空 `action`；非 `supported` 必须有 `reason`。返回冻结对象，含
  `support/action/implementation/label/reason/scopes/evidence/constraints`。
- `supportedBridgeCapability(options)`、`unsupportedBridgeCapability(reason, options)`、`unknownBridgeCapability(reason, options)`。
- `legacyInteractionCapabilities(interaction)`：把新声明转换为旧 gateway 读取的
  `{supported, action, implementation, label, reason, scopes}` 四键形状。
- `createBridgeProfile({moduleId,label,transport,interaction,text,image,history,qzone,friendRequests,allowedActions,accountVerification,evidence})`：
  返回冻结的 profile，含 `friendRequestsSupported`、`allowsAction(action)`、
  `capabilities()`（新三态表）与 `interactionCapabilities()`（旧四键）。

### `src/bridges/napcat.js`

- `NAPCAT_EXTENSION_ACTIONS`：当前 adapter 实际实现的 11 个 NapCat 扩展动作：
  `set_input_status`、`delete_msg`、`friend_poke`、`group_poke`、`set_msg_emoji_like`、
  `get_friend_msg_history`、`get_group_msg_history`、`send_qzone_msg`、`get_cookies`、
  `send_like`、`set_friend_add_request`。
- `napcatProfile`：typing（仅 private）、recall、poke、reaction、text、image、history、
  qzone、friendRequests 均声明 supported；`evidence.verification = "synthetic_not_real"`，
  `backendVersion = null`。这是 P1 过渡声明，不等于真实后端验证。

### `src/bridges/placeholders.js`

- `luckylilliaProfile`、`lagrangeProfile`：全部能力 `unknown`，原因为
  `<moduleId>_profile_not_implemented_p1`；`allowedActions = []`，
  `friendRequestsSupported = false`，`transport.mode = "unknown"`。
- 它们不能被当作 legacy NapCat 实例启动；manager 的 legacy 投影固定 `moduleId = "napcat"`。

### `src/bridges/registry.js`

- `DEFAULT_MODULE_ID = "napcat"`。
- `getBridgeModule(moduleId)`：返回冻结的公开描述（含 `implemented`、`legacy`、
  `transport`、`accountVerification`、`evidence`、`note`、`capabilities`）；未知模块返回
  `null`，不降级到 NapCat。
- `listBridgeModules()`：固定返回三个模块；P1 当时 `implemented` 为
  `[true, false, false]`，P2/P3 后为 `[true, true, true]`（见 P2-P3 文档）。
- `createBridgeProfileFor(moduleId)`：内部/测试入口，未知 moduleId 抛 `TypeError`。

### `src/bridges/manager.js`

- `LEGACY_INSTANCE_ID = "legacy-napcat"`。
- `projectLegacyOneBotInstance(config, {expectedAccountId=null})`：把旧 `config.onebot`
  投影为冻结实例：
  `{instanceId, moduleId:"napcat", legacy:true, enabled, namespace:"default",
  transport:{mode:"forward-ws",url,token}, timeoutMs, maxReconnectAttempts, botUserIds,
  accountBinding:{botAccountId:null}, verification:{required:true,mode:"readonly",expectedAccountId}}`。
- `class BridgeManager`：构造参数为
  `{getConfig,logger,socketFactory,timers,random,guardSend,guardAction,expectedAccountId,adapterFactory}`。
  暴露 `adapter`/`primary`（同一 OneBotAdapter）、`start(onEvent)`、`stop()`、
  `instanceConfig()`、`capabilities()`、`descriptor()`、`status()`。
  `status()` 在 adapter 状态上附加 `moduleId`、`instanceId`、`instance`
  （含 `legacy/enabled/namespace/accountBinding/verification`）与 `capabilities`。
- `createBridgeManager(options)`：构造工厂。

### `src/adapters/onebot.js` 新增注入

构造函数新增可选 `profile`、`moduleId`、`instanceId`、`instanceConfig`：

- `profile = null` 时使用 `napcatProfile`；旧直接 `new OneBotAdapter(...)` 行为保持。
- `instanceConfig` 可为对象或返回对象的函数；存在时读取实例的
  `enabled/transport.url/transport.token/timeoutMs/maxReconnectAttempts/botUserIds/namespace/verification`，
  否则完全走旧 `config.onebot` 路径，namespace 固定 `"default"`、核验不启用。
- `capabilities()` 委托 profile；`interactionCapabilities()`/`recallCapability()` 委托
  profile 的旧四键转换；`supportsFriendRequests` 读 `profile.friendRequestsSupported`。
- 已声明的扩展 action 在 `call()` 前经 `profile.allowsAction()` 检查，未声明抛
  `ONEBOT_CAPABILITY_UNAVAILABLE`；未知 profile 不会继承 NapCat 动作。
- `status()` 新增 `moduleId`、`instanceId`、`account`
  `{required,verification,verified,expectedId,observedId,mismatch}`；`expectedId/observedId`
  经 `maskId` 掩码。`ready` 还要求 `accountAccessAllowed`。

## 3. 装配点（`src/index.js`）

- `import { createBridgeManager } from "./bridges/manager.js"`。
- `const bridges = createBridgeManager({getConfig,logger,guardSend:sendGuard,guardAction:actionGuard});`
  `const onebot = bridges.primary;`。
- `actionGuard`、`sendGuard`、Hub、Gateway、Ingress、ReadGate 仍是唯一业务权威；Bridge 不加第二套。
- 启动：`startAdapter(bridges, "OneBot", onebot)`，事件回调仍交给同一个 `receive(onebot, event)`。
- 重连：先 `qq.stop()` 与 `bridges.stop()`，再 `bridges.start((event)=>receive(onebot,event))`。
- 状态：`/api/status` 的 `adapters.onebot` 是 manager；`isPlatformReady("onebot")` 读
  `bridges.status().ready`。管理状态不返回 token/Cookie。
- shutdown：`bridges.stop()`。FriendRequestService、TypingIndicator、Qzone Edge、
  QzoneComments、QzonePublisher 等继续持有同一 adapter，未另起客户端。

## 4. 账号核验与状态语义

- WS `open` 只把状态置为 `transport-connected`，并触发只读 `get_status`。
- legacy manager 投影的实例 `verification.required = true`：`get_status` 完成后调用
  只读 `get_login_info`；核验期间状态 `account-verifying`，`ready=false`。
- 核验成功：`account.verified=true`、状态 `verified`，随后按 `online/good` 进入
  `ready` 或 `account-unhealthy`。
- 预期账号（`expectedAccountId`）与 `user_id` 不一致：状态 `account-mismatch`，
  `ready=false`，`account.mismatch=true`；不启动账号活动。
- `get_login_info` 失败（不含账号离线）：`account-verification-failed`；账号离线保持
  `account-offline`。
- 核验前：入站 message/notice/friend-request 事实不投递；非只读 action 抛
  `ONEBOT_ACCOUNT_UNVERIFIED`；只读 `get_status`/`get_login_info` 仍可执行。
- `stop()` 与 socket `close` 重置核验状态；每次启动/重连递增代次，旧 socket 回调被忽略。
- 发送语义未变：只有明确成功回执才落到调用方；超时/断线保持 unknown，
  `ONEBOT_API_TIMEOUT` 不自动重发，`pendingRequests` 归零。

## 5. 能力边界

- NapCat：文本/图片、私聊 typing、recall、poke、reaction、history、qzone、
  friend-request 保留旧声明；真实账号/真实回执未验证。
- LLBot、Lagrange.OneBot：P1 只有 unknown 占位；typing/poke/reaction/recall/history/qzone/
  friend-request 全部 unknown，`supportsFriendRequests=false`，不能启动。
- 未实现后端不会因为 `platform` 相同就获得 NapCat 的扩展 action 或空间能力。
- P0 未锁定：两个上游的具体版本、Lagrange.OneBot 的 WS 配置正文、LLBot 仓库归属；
  因此不能声称两个替代后端“已验证可连接”。

## 6. 兼容性与行为变化

保持：

- 旧配置键 `config.onebot.*` 与 `config.policy.*` 不改名、不迁移。
- 旧 route 五元组、`namespace="default"`、`identityKey`、`dedupeKey` 格式不变。
- 旧 `send_private_msg`/`send_group_msg`、echo 关联、Bearer、重连退避、发送守卫与
  动作守卫不变。
- 直接 `new OneBotAdapter({getConfig,...})` 不传新参数时，仍走旧路径且不启用账号核验。

有意变化：

- `index.js` 装配的 legacy 实例现在要求账号核验后 ready；这是 P1 的账号归属边界，
  不是把 WS open 当 ready。没有真实账号核验时不会自动发送。
- manager 作为 `/api/status` 的 `adapters.onebot`，status 多出实例/能力/账号字段；
  token 仍不进入状态。
- 未核验实例的非只读 action 会被 `ONEBOT_ACCOUNT_UNVERIFIED` 拒绝。

## 7. 验证

- 新增 `test/bridge-p1.test.js`：6/6 通过，覆盖旧键单实例、能力不串、核验前不 ready/
  不投递/不放行、账号不符、成功与 unknown 不重发、stop→start 旧回调隔离、disabled。
- 直接受影响旧样本：`test/adapters.test.js` 23/23、`test/gateway-interactions.test.js` 3/3、
  `test/typing.test.js` 8/8、`test/gateway-correction.test.js` 8/8。
- 改动文件 `node --check` 通过；未跑全量测试，不能把子集当全项目通过。
- 完整命令、退出码与未测项见 `.harness/bridge-implementation/P0-P1/self-test.md`。

## 8. 未完成与下一阶段入口

- P2：为 `MODULE_IDS.LUCKYLILLIA` 增加一个真实 profile（先锁定上游版本/WS 认证事实），
  在 registry 中把 `implemented` 改为 `true`，并让 manager 能按实例 `moduleId` 创建对应
  profile。占位 profile 不能直接改成 supported 来“完成”P2。
- P3：同 P2，为 `MODULE_IDS.LAGRANGE` 增加 Lagrange.OneBot profile；不能把
  Lagrange.Core 当作 WS 服务端。
- P4：在现有 `accountBinding`/`verification` 基础上做账号活动所有权、人工切换、
  旧配置迁移；切换必须等 in-flight settle，unknown 不重放。
- P5：在现有状态字段基础上接管理 UI/CAS；不要新增任意 action 调试台。
- P6：真实后端、真实账号、真实消息与外发验收另行授权；当前所有“可用”声明仅为合成验证。

未完成项：多实例、自动故障转移、历史回灌、跨后端消息 ID 映射、真实 Cookie/空间联调、
多账号同时运行、完整 UI 与配置迁移。
