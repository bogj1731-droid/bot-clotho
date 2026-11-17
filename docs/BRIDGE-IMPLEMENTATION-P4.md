# Bridge P4 实现与交接：账号所有权、人工切换与精确 target

> 状态：P4 代码边界已实现并经合成假 socket 验证；P5/P6 未完成。日期：2026-11-16。
> 本文只描述实际代码与合成验证，不证明真实 LLBot/Lagrange/NapCat、真实账号或真实空间可用。
> 基线：P1 `1829717ad585a79a8231b8e9434ff2dcad575fea`；P2/P3 提交
> `0fd351dc93ab85fab41336c615a1f52f39bcb314`。P0 上游版本/WS 正文仍未锁定，
> 替代后端证据保持 `backendVersion:null`、`synthetic_not_real`。

## 1. 范围与不变项

P4 只做四件事：

1. 在现有 `config.onebot` 之外增加显式 `bridges` 配置权威，支持旧 legacy 与 managed
   两种模式；managed 不回落旧 NapCat。
2. 用真实 `get_login_info` 账号 + namespace 做进程内唯一 owner，跨模块也不能双活。
3. 人工切换时先 fence 旧实例、取消可取消的 pending、等真实在途 settle 或原超时后，
   再停旧、启新、重新核验；旧 target/unknown 不迁移、不重发。
4. 把新后端的内部消息 ID 域与 raw 协议 ID 分开，并让空间只绑定当前 NapCat owner。

不变项：唯一 OneBot 传输/队列/echo/超时/重连、唯一 Ingress/ReadGate/Hub/Gateway、
旧 route 五元组与 NapCat dedupe 历史键、旧 `config.onebot`/`config.policy` 键、官方 QQ
路径、现有 CAS/空密钥保留/公开脱敏、Cookie 只在内存。没有新增自动故障转移、第二账本、
第二预算、历史回灌或跨后端 ID 映射。

## 2. 配置 schema 与保存语义

默认配置新增（`src/config.js`）：

```json
{
  "bridges": {
    "mode": "legacy",
    "qzoneInstanceId": "",
    "instances": []
  }
}
```

`mode`：

- `"legacy"`（默认）：只使用旧 `config.onebot`，`bridges.instances` 不启动；这是兼容默认。
- `"managed"`：只使用 `bridges.instances`，完全忽略 `config.onebot`；实例为空或全部
  `enabled:false` 时保持停止，不会偷偷回落 NapCat。

实例字段（全部按此 schema 校验；`enabled` 缺省为 false）：

```json
{
  "instanceId": "napcat-main",
  "moduleId": "napcat",
  "enabled": false,
  "namespace": "default",
  "transport": {
    "mode": "forward-ws",
    "url": "ws://127.0.0.1:3001",
    "token": ""
  },
  "accountBinding": { "botAccountId": "10001" },
  "verification": { "required": true, "mode": "readonly", "expectedAccountId": "10001" },
  "timeoutMs": 10000,
  "maxReconnectAttempts": 8,
  "botUserIds": []
}
```

校验要点：

- `instanceId` 非空且唯一；`moduleId` 只能是 `napcat`、`luckylillia`、`lagrange`。
- 只支持 `transport.mode:"forward-ws"`；URL 必须 `ws:`/`wss:`；启用实例 URL 不能为空。
- `verification.required` 不能为 false；`expectedAccountId` 只是预期，实际 owner 以
  `get_login_info` 的 `user_id` 为准。
- `qzoneInstanceId` 非空时必须指向一个已声明的 `moduleId:"napcat"` 实例。
- 最多 32 个实例；公开配置递归删除 `secret/apikey/token` 键。
- 保存继续走现有 `saveConfig`/设置 API 的 CAS：`expectedVersion` 不符抛
  `VERSION_CONFLICT`；空白 `transport.token` 保存时按 `instanceId` 保留上一次真实 token。
  没有自动迁移、没有双向写、没有第二个密钥文件。
- 保存与启用是两件事：保存 `enabled:false` 不会启动；`enabled:true` 也只是配置意图，
  真正启动/停止由 `bridges.reconcile()`、`startInstance`、`stopInstance` 或下次启动执行。

## 3. 所有权、目标与切换

### 3.1 账号锁

`src/bridges/account-lock.js` 维护进程内 `owners`：

- 键为 `${namespace}:${真实账号}`，**不包含 moduleId/instanceId**。
- adapter 在 `get_status` 后调用只读 `get_login_info`；账号核验成功后才认领 token。
- 同一账号已有其他 token：状态 `account-in-use`，`verified=false`、`ready=false`，
  不投递、不发送；不会因为换一个 moduleId 就绕过。
- `stop()`、预期账号不符、核验失败会释放该 token；不同账号可并行 ready。

### 3.2 目标捕获

adapter 在真实入站事实/好友申请上附加：

```js
event.target = {
  instanceId, moduleId, namespace, accountId,
  generation, epoch, domain
};
event.rawMessageId = rawPlatformMessageId;
event.messageDomain = domain;
```

`generation` 是连接代次，`epoch` 是进程内唯一 epoch。managed 的发送必须带 target；
`BridgeFleet._entryForEvent` 校验：实例仍存在、module 一致、generation/epoch 未过期、
实例 ready、真实账号一致、当前 owner 就是该实例。任何不一致抛
`BRIDGE_TARGET_MISSING/STALE/MISMATCH/NOT_READY` 或
`BRIDGE_MESSAGE_ID_DOMAIN_MISMATCH`，绝不回退到当前默认实例。

后台创建点：

- `ChatExitState.markTerminated` 与 `#commitTermination` 把 `event.target` 存为
  `bridgeTarget`；`normalizeEntry`/`validateState` 保留它。
- `FollowUpScheduler` 发送的事件带 `target: entry.bridgeTarget`。managed 下目标缺失或实例
  已停用/不在配置中，在 AI 生成和发送前跳过（`missing_bridge_target`/
  `stale_bridge_target`），不把旧工作搬到新 owner。
- 旧状态没有 target 时保守跳过；不做发送时“当前默认”选择。

### 3.3 人工切换

入口：`manager.switchTo(instanceId, { expectedAccountId, timeoutMs })`。

顺序：

1. `sync({start:false})` + `_syncOwners()`，要求当前恰好一个活动 owner；目标必须已保存且
   `enabled:true`。
2. 目标实例若已作为候选运行（可能被旧 owner 账号锁挡成 `account-in-use`），先停掉它。
3. 旧 adapter `fence()`：停止接收新入站、拒绝新的非只读动作/发送。
4. `setFenceHandler` 钩子取消该账号尚未开始的 batcher 批次；Hub 已受理的 AI 工作不在这里
   退款、不提前释放动作槽。
5. `drain()` 等旧 pending 按原 echo/原超时真实 settle；超时仍 unknown，不早报 sent。
6. 停旧 adapter、释放 owner/账号锁；旧回调/旧 echo 只能结算原 attempt。
7. 启动目标、重新 `get_login_info` 核验、重新认领账号锁，等待 `ready`；账号必须与旧
   owner 一致。成功返回 `{status:"switched", oldInFlightUnknown}`；失败停目标并返回
   `{status:"failed", reason, oldInFlightUnknown}`，账号保持不可用，不自动回滚/切换。
8. `onOwnerChange` 使空间会话失效并刷新 route；旧 unknown 不重发、旧队列不迁移。

## 4. 消息 ID 域、引用/撤回/自身消息

- NapCat/legacy：`platformEventId` 保持 raw ID，旧 route/dedupe/history 键不变。
- 非 NapCat：内部 `platformEventId` 编为 `${moduleId}:${realAccountId}:${raw}`；
  `fact.metadata.rawPlatformEventId` 与 `event.rawMessageId` 保留 raw；`replyToKey` 同样编码。
  连接代次不进入持久 dedupe 域，重连不会把同一消息重新记账；`dedupeKey` 使用编码后的内部 ID。
- 发送动作本身不带消息 ID；撤回 API 调用前把内部域 ID 解为 raw。非 NapCat 的成功发送回执
  对内部返回 `${moduleId}:${accountId}:${raw}`，并在 `raw_message_id` 保留原始平台 ID；
  NapCat 继续返回旧 raw 回执形状。新实现的 `recall` 只接受本域编码 ID 或本连接成功发送过的
  raw ID；跨域（例如 NapCat 事件撤回 LLBot ID）抛 `ONEBOT_MESSAGE_ID_DOMAIN_MISMATCH`，
  不发任何请求。
- `gateway/self-message.js` 统一用实现域 `platformEventId` 做 ledger/receipt 匹配；原始
  `metadata.rawPlatformEventId` 只作追溯，不再作为跨实现对账键。ledger 的
  `platform_message_id` 保存内部域 ID，只有实际 OneBot API 调用使用 raw。
- 旧 NapCat 历史仍按旧 raw ID 可读；LLBot/Lagrange 的旧引用没有同域证据时显示不可用，
  不自动映射、不伪造自身记忆。

## 5. 空间（Qzone）

- 只有当前真实账号 owner 是已启用、已声明的 NapCat 实例时，`qzoneEntry()` 才可用；
  多个 NapCat 实例必须显式 `bridges.qzoneInstanceId`，否则 `QZONE_PROVIDER_UNAVAILABLE`。
- `bridges.qzoneAdapter()` 返回受限句柄，只允许
  `get_cookies`/`send_qzone_msg`/`get_login_info`/`get_status`/`get_friend_list`；
  其他 action 抛 `QZONE_ACTION_NOT_ALLOWED`，不落网络请求。
- 句柄绑定 `instanceId + generation + account + epoch`；owner/代次变化使旧会话失效。
- `QzonePublisher` 在创建发布工作时捕获可信 target，异步 `beforeSend` 后仍把该 target 带到
  `QzoneEdge.publish`，并在最终 `send_qzone_msg` 前由 adapter/handle 再次核对实例、模块、
  账号、连接代次与 epoch；目标失效时拒绝或按真实结果结算，不在发送时重新选择 provider。
- `QzoneWebClient` 额外记录 session scope 与 cookie `uin`；scope 变化强制重取，
  `uin` 与当前真实账号不一致抛 `COOKIE_ACCOUNT_MISMATCH` 并清空内存 session。
- Cookie 仍只在内存；配置/状态/日志/导出不出现 Cookie 或 token。
- LLBot/Lagrange owner 不继承空间扩展；空间不可用不阻塞普通聊天。

## 6. 公开入口与装配

### `src/bridges/manager.js`

保留原有构造方式：

```js
createBridgeManager({
  getConfig, logger, socketFactory, timers, random,
  guardSend, guardAction,
  moduleId, instanceId, instanceConfig, // 显式单实例，P2/P3 兼容
});
```

managed 新增/委托：

- `reconcile()`、`startInstance(id)`、`stopInstance(id)`、`switchTo(id, options)`
- `listInstances()`、`status()`、`capabilities(id?)`、`descriptor(id?)`
- `canServe(route)`、`qzoneAdapter()`、`qzoneRoute()`、`qzoneAccountId()`
- `setOwnerChangeHandler(fn)`、`setFenceHandler(fn)`

`status()` 汇总 `mode/instances/activeAccounts`，实例状态含 `enabled/running/ready/state/
transportConnected/selfId/account/connectionGeneration/epoch/fenced/owner/lastError`；
不返回 token。`configEffective()` 只返回 `hasToken` 与 `expectedAccountIdConfigured`。

保存的 `bridges.mode` 与当前进程实际模式不一致时，`status()` 额外返回
`effectiveMode`、`configuredMode`、`requiresRestart:true` 与 `restartMessage`，并把
`ready`/`connected` 置 false、`state` 标为 `restart-required`。旧模式会围栏拒绝新的发送/
空间发布/实例操作，已发出 RPC 仍在原连接结算或超时；保存成功不等于热切换生效，需手动重启
进程后重新确认状态。

### `src/index.js`

- 启动/重连/停止仍由 manager 负责；reconcile 在配置变更时执行。`bridges.mode` 的变更不会
  热重建 manager，只进入待重启状态；实例列表变更仍由 reconcile 处理。
- `isPlatformReady` 用 `bridges.canServe(route)`；不再用一个全局 ready 代表所有 route。
- 空间 Edge/Comments/Publisher 用 `bridges.qzoneAdapter()`；owner 变化时
  `qzoneEdge.invalidateSession()` 并刷新 `botRoute`。
- fence 钩子调用 `batcher.cancelAccount(accountId,{namespace})`；只取消尚未开始的合并批次，
  已开始生成/发送的原样等待真实结果。
- `onOwnerChange` 不重放旧任务，只更新 route/空间会话。

## 7. P5 调用方式（示例）

P5 应复用现有设置页/CAS/API，不新增第二保存通道：

```js
// 1) 读取当前生效配置与实例状态
const instances = bridges.listInstances();
const effective = bridges.configEffective();

// 2) 通过现有 saveConfig/设置 API 保存（带 expectedVersion；token 留空表示保留）
//    { bridges: { mode: "managed", qzoneInstanceId: "napcat-main", instances: [...] } }

// 3) 保存后让运行态对齐
await bridges.reconcile();

// 4) 显式启动/停止/切换（人工操作，默认不自动做）
await bridges.startInstance("napcat-main");
await bridges.stopInstance("llbot-main");
const result = await bridges.switchTo("llbot-main", { expectedAccountId: "10001" });
```

失败原因应显示真实错误码：`account-in-use`、`account-mismatch`、
`BRIDGE_SWITCH_TARGET_DISABLED`、`BRIDGE_SWITCH_NO_ACTIVE_OWNER`、
`BRIDGE_SWITCH_ACCOUNT_MISMATCH`、`BRIDGE_TARGET_STALE`、`QZONE_PROVIDER_UNAVAILABLE` 等。
保存成功不等于已启动；`enabled:true` 不等于账号已核验；WS 连接不等于 ready。

## 8. 验证与未验证

合成验证（2026-11-16）：

- `node --test test/bridge-p4.test.js`：6/6 通过。
- `node --test test/bridge-p1.test.js test/bridge-p2-p3.test.js`：11/11。
- `node --test test/adapters.test.js test/config.test.js`：31/31。
- 直接相关 gateway/follow-up/qzone 9 个文件：124 个测试，108 通过、16 旧跳过、0 失败。
- `node --test test/message-batcher.test.js`：20/20。
- 11 个产品改动文件 `node --check` 通过。
- 未跑全量测试；没有真实后端、真实账号、真实外发、真实空间 Cookie、真实回滚演练。

已知限制：

- P0 版本/WS 正文/真实能力仍未锁定；不能声称 LLBot/Lagrange 已验证可连接。
- P5 管理 UI/CAS 页面未做；P4 只提供管理入口。
- 没有自动故障转移、历史回灌、跨后端 ID 映射、同账号双活、多账号同时运行。
- 真实在途结算、后台晚安/回访的实际运行、真实空间会话失效尚未观察。
- 回滚必须显式停新连接、改回 `bridges.mode:"legacy"` 或停用目标并 `reconcile()`，
  不能只 `git checkout` 假装运行数据/账号锁也回滚；已外发事实不撤销。
