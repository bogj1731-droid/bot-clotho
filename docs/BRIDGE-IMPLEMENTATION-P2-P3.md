# Bridge P2/P3 实现与交接

> 状态：LLBot（P2）与 Lagrange.OneBot（P3）的 OneBot 11 标准 profile、静态注册与
> 显式单实例构造入口已实现，仅经合成假 socket 验证；P0 外部版本/配置正文仍为
> unknown，P4 代码边界后续已完成（见 `docs/BRIDGE-IMPLEMENTATION-P4.md`），P5–P6 未完成。
> 日期：2026-11-16。基线/检查点：`1829717ad585a79a8231b8e9434ff2dcad575fea`。
> 本文不表示替代后端当前可登录/可外发；真实连接、登录、消息 ID 与回执均未验证。

## 1. 本阶段做了什么

- 新增 `src/bridges/onebot11.js`：共享的 OneBot 11 标准最小 profile 工厂，只声明
  账号核验、文本/图片发送与共享标准化已覆盖的入站消息/通知；不复制 NapCat 声明。
- 新增 `src/bridges/luckylillia.js`、`src/bridges/lagrange.js`：两个替代后端各自带
  证据来源与限制说明，能力表来自同一工厂。
- `src/bridges/registry.js` 将两个模块标为 `implemented: true`，transport 为
  `{mode:"forward-ws", authentication:"bearer"}`；仍不自动启动，也不改变默认实例。
- `src/bridges/manager.js` 新增 `projectExplicitBridgeInstance(...)` 与显式
  `moduleId/instanceId/instanceConfig` 构造参数；默认无参构造仍是 legacy NapCat。
- `src/bridges/placeholders.js` 保留旧导入路径，改为 re-export 真实 profile，不再
  冒充 unknown 占位。
- 复用同一 `OneBotAdapter`、socketFactory、echo/超时/重连、发送门与动作守卫；
  没有新增发送、预算、历史或第二条 commit 路径。

## 2. 实际公开导出与签名

### `src/bridges/onebot11.js`

```js
export const ONEBOT11_IMPLEMENTATION = "onebot11";

export function createStandardOneBot11Profile({
  moduleId,                       // "luckylillia" | "lagrange"
  label,
  source,                         // 官方公开索引来源字符串
  backendVersion = null,
  constraints = [],
} = {}) // -> 冻结 profile，含 capabilities()/interactionCapabilities()/allowsAction()
```

- `moduleId` 只接受两个替代后端；NapCat 仍走 `napcat.js`，不混用。
- `source` 必填；evidence 固定 `backendVersion`（默认 `null`）与
  `verification: "synthetic_not_real"`。
- `allowedActions = []`；NapCat 的 11 个扩展动作不会被继承。

### `src/bridges/luckylillia.js` / `src/bridges/lagrange.js`

```js
export const LUCKYLILLIA_EVIDENCE = Object.freeze({ backendVersion: null, source, verification: "synthetic_not_real" });
export const luckylilliaProfile = createStandardOneBot11Profile({ ... });

export const LAGRANGE_EVIDENCE = Object.freeze({ backendVersion: null, source, verification: "synthetic_not_real" });
export const lagrangeProfile = createStandardOneBot11Profile({ ... });
```

证据 source 只记录批准方案中已有的官方公开索引（未读正文）：

- LLBot：`https://github.com/LLOneBot/LuckyLilliaBot`、`https://luckylillia.com/guide/develop`、
  `https://luckylillia.com/guide/config`。
- Lagrange：`https://github.com/LagrangeDev/Lagrange.Core`、
  `https://lagrangedev.github.io/Lagrange.Doc/v1/Lagrange.OneBot/Config/`、
  `https://lagrangedev.github.io/lagrange-config-generator/`。

仓库归属、版本、WS 配置字段/认证格式均未锁版本核验；这里没有用
`web_search` 补查，因为批准索引已足够定义代码边界，且不应把索引当正文或真实验证。

### `src/bridges/registry.js`

- `getBridgeModule(moduleId)` 三个模块均 `implemented: true`；替代后端的 transport
  是 `forward-ws` + `bearer`，accountVerification 为 `required`。
- `getBridgeModule("unknown-backend")` 仍返回 `null`，不降级到 NapCat。
- `createBridgeProfileFor(moduleId)` 未知 moduleId 抛 `TypeError`。

### `src/bridges/manager.js`

```js
export function projectExplicitBridgeInstance(instance = {}, { moduleId, instanceId } = {});

export class BridgeManager {
  constructor({
    getConfig, logger, socketFactory, timers, random,
    guardSend, guardAction, expectedAccountId,
    moduleId = null, instanceId = null, instanceConfig = null,
    adapterFactory,
  });
}
```

显式投影规则：

- 必须同时提供 `instanceId` 与 `instanceConfig`（对象或返回对象的函数）；
  显式实例必须提供 `moduleId`。
- 只接受 `transport.mode = "forward-ws"`；缺省按 forward-ws 处理。
- 强制 `verification.required = true`；`verification.expectedAccountId` 或
  `accountBinding.botAccountId` 作为预期登录账号。
- `enabled` 缺省为 `false`；新实例不会因“存在配置”自动启动。
- 只读显式实例配置，不读/不改写 `config.onebot`；不存在隐式回落。
- `status().instance.legacy` 由实例类型决定；`status()` 仍不返回 token。

默认无参构造保持 P1 语义：legacy NapCat、`instanceId="legacy-napcat"`、旧
`config.onebot` 投影。legacy 路径显式传非 `napcat` 的 `moduleId` 会抛错，避免
把替代后端误装成 legacy 实例。

## 3. 能力边界（声明 ≠ 真实可用）

| 能力 | LLBot | Lagrange.OneBot | 依据/限制 |
| --- | --- | --- | --- |
| 登录账号核验 | supported | supported | `get_status` + `get_login_info`，预期账号不符不 ready |
| 私聊/群聊文本 | supported | supported | 标准 `send_private_msg`/`send_group_msg` 数组消息段 |
| 私聊/群聊图片 | supported | supported | 标准 `image` 段；发送前仍由 ResourceAuthority hydrate |
| typing | unsupported | unsupported | 非 OneBot 11 标准，不继承 NapCat `set_input_status` |
| poke / reaction | unsupported | unsupported | 不继承 NapCat `friend_poke`/`group_poke`/`set_msg_emoji_like` |
| recall | unknown | unknown | `delete_msg` 的 message_id 类型/ID 域未验证；首版不启用 |
| history | unknown | unknown | 首版禁止自动历史回灌 |
| friend-requests | unknown | unknown | 入站 request 事实可标准化；批准/拒绝动作未验证，`supportsFriendRequests=false` |
| qzone | unsupported | unsupported | 空间只走现有 NapCat/Qzone Edge 边界 |

- 标准入站 `message`/`notice` 仍由共享 `normalizeOneBotEvent` 处理；能力表的
  uncapable 是指**外发动作**，不是丢弃入站事实。
- 未知扩展在 `OneBotAdapter.call()` 的 profile 检查处被拒绝，
  `error.code = "ONEBOT_CAPABILITY_UNAVAILABLE"`，不会先发请求再失败。
- `evidence.backendVersion = null`、`verification = "synthetic_not_real"`；
  这既不是“P0 通过”，也不是“真实后端可用”。

## 4. P4 可用的构造入口（不是 P4 实现）

当前入口只构造**一个显式实例**，供后续 P4 的实例表/owner 切换复用：

```js
const bridges = createBridgeManager({
  getConfig,
  logger,
  socketFactory,
  guardSend,
  guardAction,
  moduleId: "luckylillia",             // 或 "lagrange"
  instanceId: "llbot-main",
  instanceConfig: {
    moduleId: "luckylillia",
    instanceId: "llbot-main",
    enabled: false,                    // 新实例默认关
    transport: { mode: "forward-ws", url: "ws://127.0.0.1:6701/onebot", token: "..." },
    timeoutMs: 10000,
    maxReconnectAttempts: 8,
    botUserIds: ["..."],
    accountBinding: { botAccountId: "..." },
    verification: { required: true },
  },
});
```

P4 仍需实现，且不能把上面的构造入口当成完整答案：

- 多实例集合、静态 registry 之外的发现/管理；
- 同逻辑账号单活动 owner、候选捕获与人工切换；
- 切换前的暂停/取消 pending、在途 settle、旧实例 owner 撤销；
- unknown 不重放、旧回调按原 attempt 隔离；
- 原始消息 ID 与后端 ID 域分开，跨后端撤回/引用明确拒绝。

## 5. 验证

- `node --check`：`src/bridges/onebot11.js`、`luckylillia.js`、`lagrange.js`、
  `placeholders.js`、`registry.js`、`manager.js`、`test/bridge-p1.test.js`、
  `test/bridge-p2-p3.test.js` 均通过。
- `node --test test/bridge-p1.test.js test/bridge-p2-p3.test.js`：11/11，退出码 0。
  - P1 既有 6 项保留：旧键/旧 route/dedupe、核验前后、账号不符、成功/超时 unknown
    不重发、stop→start 代次隔离、disabled。
  - P2/P3 新增 5 项：两个 profile 参数化的 Bearer/账号核验/私群文本图片/未知扩展
    零请求、显式新实例默认 disabled 且不回落旧配置、LLBot 预期账号不符不投递不发送。
- 首败：新测试最初把 `routeKey()` 返回值当数组比较；实际是 JSON 字符串，改为
  `assert.equal(routeKey(...), JSON.stringify([...]))` 后通过。
- 未跑全量测试；未调用真实 LLBot/Lagrange.OneBot，也未验证真实账号、消息 ID、
  图片格式/大小、Token 认证细节或平台版本。

## 6. 已知限制 / 未验证

- P0 外部证据仍不完整：LLBot 仓库归属/版本、Lagrange.OneBot WS 配置正文/版本、
  两个后端的维护状态与真实登录成功率均未知。
- 未证明任一替代后端能被本客户端成功连接；`forward-ws` + Bearer 只是批准方案
  的索引表述与代码边界。
- P4 多实例/owner/切换/迁移代码边界后续已完成，见 `docs/BRIDGE-IMPLEMENTATION-P4.md`；
  P5 UI/CAS、P6 真实账号与外发未做。
- 未验证跨后端 `message_id` 域、撤回/引用、好友审批、群通知逐项差异。
- `placeholders.js` 仅为兼容 re-export；后续消费者应直接从模块文件导入。

## 7. 下一阶段入口

- P4：已完成，入口与配置见 `docs/BRIDGE-IMPLEMENTATION-P4.md`；真实切换仍待 P6。
- P5：在 `status().instance` 与能力表上接管理 UI/CAS；状态仍不得输出 token。
- P6：真实后端/账号/消息/外发验收另行授权；之前只能写“合成对接通过”。
