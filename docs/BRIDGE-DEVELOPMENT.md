# Bridge 模块化开发方案：NapCat、LuckyLilliaBot、Lagrange

> 状态：开发方案；P0 部分证据、P1–P5 已实施（仅合成假 socket/纯函数/直接 HTTP handler 验证，P0 外部版本证据与 P5 真实浏览器仍为 unknown），P6 未完成。日期：2026-11-16（P5 记录 2026-11-17）。代码核对基线：`89005996161eb4fe6fdf07b3cdc4a4f5e3885f27`；P1 实施基线：`cfd34ac81132b4b71085961848ad9762bc8c8bf7`；P1 检查点：`1829717ad585a79a8231b8e9434ff2dcad575fea`（P2/P3 基于该工作区实现，未提交）。
> 本文不是安装成功证明，也不表示三个后端当前均能登录 QQ。实施与真实账号联调须另行确认。

## 1. 目标、范围与决策

用户反馈 NapCat 当前失效，要求保留其 Bridge，同时新增 LuckyLilliaBot 与 Lagrange.Core 对接；因此 Bridge 模块化优先于人格、画像和行为扩展。模块化解决“可以更换接入实现”，不承诺消除 QQ 协议变化、账号风控或后端停止维护造成的不可用。

### 1.1 核心方案

采用 **一个公共 OneBot 11 客户端 + 三个后端能力配置/差异适配 + 一个实例管理入口**。三个 Bridge 是可独立选择、可解释能力差异的模块，不是复制三份 WebSocket、消息队列与发送记账。

- 保留 NapCat 的现有功能与兼容入口，不要求删除现有安装。
- LuckyLilliaBot 首版使用其 OneBot 11 接口，不同时实现 Satori、Milky。
- Lagrange 路线优先对接独立运行的 **Lagrange.OneBot**；不将 C# Core 嵌入 Node.js，也不自行实现 NTQQ 协议。
- 第一可用版本允许配置多个实例，但同一逻辑 bot 账号仅一个实例获得活动接入权；不做自动跨后端故障转移。
- 官方 QQ 适配器保留。第一轮不强制把它重写成 OneBot，不把官方 QQ 标识与个人 QQ 标识自动合并。
- 所有业务继续经过现有 Ingress、ReadGate、Hub、Engine、Gateway。Bridge 不拥有第二套记忆、预算、调度或发送事实库。

### 1.2 首版功能优先级

这是建议的阶段范围，不是用户已逐项确认的全功能承诺：

1. 必须先交付：实例配置、连接状态、账号核验、私聊/群聊文本收发、图片收发、真实消息 ID、停止与人工切换。
2. 按后端证据开放：引用回复、自身消息撤回、入群/退群/禁言/撤回通知、好友请求。
3. 不阻塞基础上线：语音、历史拉取、戳一戳、表情回应、输入状态、空间。
4. 后端不支持或尚未核实的能力明确 unavailable/unknown，不返回伪成功，不偷偷切换另一个后端执行。

### 1.3 明确不做

插件市场、远程下载安装/运行任意模块、热更新、同账号多后端同时收发、自动接管 QQ 登录、规避平台风控、人格归属重构、重建数据库、全部平台 API 封装，以及新增 Web 框架、数据库驱动或转码依赖。

## 2. 信息来源与可信程度

### 2.1 外部依据

本次公开搜索取得了官方页面的索引摘要，但页面正文抓取被地址检查拒绝。下列内容只作为可行性依据，不能代替锁定版本后的接口核验：

| 对象 | 官方入口 | 本次可确认的范围 |
| --- | --- | --- |
| LuckyLilliaBot | 用户提供的 [LuckyLilliaDev 仓库](https://github.com/LuckyLilliaDev/LuckyLilliaBot)；索引命中的 [LLOneBot 仓库](https://github.com/LLOneBot/LuckyLilliaBot) | 官方索引说明支持 OneBot 11、Satori、Milky；仓库归属/迁移关系尚未通过正文核验 |
| LLBot 对接 | [协议开发](https://luckylillia.com/guide/develop)、[配置](https://luckylillia.com/guide/config) | 索引说明正向 WS 是 LLBot 服务端、bot 客户端；存在反向 WS，Token 使用 Authorization/Bearer |
| Lagrange.Core | [仓库](https://github.com/LagrangeDev/Lagrange.Core) | C# NTQQ 实现，存在 Lagrange.OneBot 对接路线，不等于 Core 本身就是一个可直接连接的 WS 服务 |
| Lagrange.OneBot | [配置文档](https://lagrangedev.github.io/Lagrange.Doc/v1/Lagrange.OneBot/Config/)、[配置生成器](https://lagrangedev.github.io/lagrange-config-generator/) | 使用 appsettings.json 配置网络服务；具体 WS 模式、字段、认证与返回格式需锁版本核验 |

尚未核实：两项目当前维护状态、登录成功率、适用平台/运行时、发布版本、扩展动作、语音编码、历史 ID 稳定性、空间支持及依赖许可细节。不得从星数、README 标题或“支持 OneBot”推导这些能力。

如果上游某版本实际不可登录，应记录“协议适配完成，部署可用性未达标”，而不是通过合成测试宣称替代成功。

### 2.2 本地源码事实

| 位置 | 当前事实与改造意义 |
| --- | --- |
| [OneBotAdapter](../src/adapters/onebot.js#L43) | 已有 WS 连接、echo 关联、超时、重连、账号状态、发送门；优先复用 |
| [发送](../src/adapters/onebot.js#L195) | 已使用 send_private_msg/send_group_msg，保留治理守卫 |
| [互动能力](../src/adapters/onebot.js#L229) | 当前直接声明 NapCat 扩展；换 URL 不能解决能力误报 |
| [连接配置](../src/adapters/onebot.js#L628) | 读取单一 config.onebot；框架作为正向 WS 客户端并带 Bearer |
| [应用装配](../src/index.js#L1522) | 直接 new OneBotAdapter，后台 route、ready 检查等捕获单一实例 |
| [稳定键](../src/core/keys.js#L11) | route 是 platform/namespace/botAccountId/conversationType/conversationId；不得随意改键导致历史断裂 |
| [空间 Edge](../src/edges/qzone.js#L1) | 存在 NapCat 原生动作及 Web 兼容路径；不是通用 OneBot 能力 |
| [架构](ARCHITECTURE.md) | 已有唯一发送、来源授权、费用与恢复治理权威，Bridge 只能接入，不能替代 |

以上为局部只读核对，不是完整代码审计或运行验证。实现阶段应沿真实调用点补齐影响清单，不因本文列举而忽略其他消费者。

## 3. 模块边界和目录建议

以下路径和签名是设计草案，尚不存在；可在实现时合并过小文件，但不可改变职责归属。

```text
src/bridges/
  registry.js                 内置模块目录，静态注册
  manager.js                  配置实例、生命周期、账号活动所有权
  contract.js                 少量输入/状态/能力约定
  onebot11/
    transport.js              从现有适配器渐进提取的 WS/echo/连接逻辑
    profile.js                基础协议与后端差异组合
  napcat.js                   NapCat 模块描述、扩展动作映射
  luckylillia.js              LLBot 模块描述、已验证差异
  lagrange.js                 Lagrange.OneBot 模块描述、已验证差异
```

不要求第一步就搬走整个 OneBotAdapter。先让旧类成为兼容外壳，注入实例配置和能力 profile；确认行为未变后，再移动真正共用的传输代码。避免一边改协议，一边大规模重排业务文件。

依赖方向：

```text
backend process → OneBot transport/profile → normalized event
  → existing Ingress/ReadGate/Hub/Engine/Gateway
  → BridgeManager resolves captured target → exact backend transport
```

BridgeManager 负责找到正确实例，不负责替 Gateway 重试消息、写 assistant 历史、补发过期任务或重新计算预算。

### 3.1 模块、实例、账号

- moduleId：实现种类，如 napcat、luckylillia、lagrange。
- instanceId：一份连接配置及其运行对象，不等于 QQ 账号。
- accountKey：经过实际登录信息核验的逻辑 bot 账号绑定，包含现有平台/namespace/botAccountId。
- connectionGeneration：实例重连或切换时递增的内存代次，防止旧回调污染新连接。

同一账号可配置多个候选实例，但只有一个活动 owner。账号未知的连接不能发消息、生成主动 route 或宣称 ready。预期账号与 get_login_info 不一致时停止激活，不通过收到任意 self_id 自动改绑定。

多账号同时运行只在单账号切换完成后进入独立阶段验收；此时全局/route 动作槽、预算和权限继续复用已有服务，不创建每实例独立业务世界。

### 3.2 模块接口草案

```js
// 设计接口，不是现有导出。
createBridge({ instanceConfig, logger, guards, clock, socketFactory })
// -> start(onEvent), stop(), status(), capabilities(context),
//    send(event, reply, options), recall(event, messageId, options)
```

初版保持现有 send/event/reply 契约，减小 Gateway 变更。typing、poke、reaction、history、friendRequest、qzone 作为明确可选能力暴露；不要给业务层一个无限制 call(action, params) 逃生口。底层 call 可留在协议模块内部。

静态 registry 就是第一版“模块发现”。可在现有平台设置页选择模块并管理实例，不新增插件商店。停用只停连接和新工作，不删除历史；删除实例配置需先停用且保留逻辑账号及账本引用。

## 4. 身份、消息 ID 与历史兼容

### 4.1 不把实现名称写成业务平台

从 NapCat 换成 LLBot，不应把用户身份、route 和记忆全部变成陌生数据。旧 OneBot 路线优先保留现有 platform/namespace/botAccountId；moduleId、instanceId 属于接入来源信息，不直接替换历史主键。

也不要为了命名更漂亮，把旧 platform=onebot 全量改成 qq。现有官方 QQ 的身份空间可能不同，没有证据不能自动合并。

若来源元数据需要持久化，应在现有事件/投递记录上增加最少字段或版本化附加信息；不另建第二事件账本。实施前确认 schema 是否已经提供承载位置，有必要才添加新迁移，绝不改写已提交的旧迁移。

### 4.2 特别注意：OneBot message_id 不保证跨实现相同

同一条 QQ 消息在三个实现中可能有不同的 OneBot ID，甚至 ID 只在特定实现/进程中有意义。不得假定字符串相同就代表同一消息，也不得用正文+时间近似哈希永久合并。

建议区分：

- 业务 route：保持旧值，继续定位同一段会话。
- 原始协议 ID：精确保留字符串，用于该后端的引用、撤回、查询。
- ID 域：账号 + 后端/已证明的 ID 域；跟随事件来源与投递事实。
- 内部事件 ID：继续由现有账本产生；若上游有经核验的稳定 QQ 原生标识，才能作为跨实现别名依据。

现有 dedupeKey 只组合 route/kind/direction/platformEventId，因此新增 ID 域必须明确兼容方案：旧 NapCat 记录沿用原键；新后端在标准化的去重专用标识中编码域，原始协议 ID 另存，不能把编码后的内部标识传回 API。还需核对 self-message、来源引用与投递关联，不能只改 dedupeKey 一处。

跨后端没有可靠映射时，不能保证切换前后历史回灌自动去重。首版禁用自动历史回灌；切换有明确采集边界，保留限制说明。不能靠吞掉所有旧时间戳事件来伪装无重复。

### 4.3 旧消息操作

旧消息由 NapCat 发送、新活动实例是 LLBot 时：

- 无可靠映射，不允许用旧 ID 在新后端撤回、引用或查询。
- 不为一次撤回偷偷唤醒旧实例，打破单 owner。
- UI/工具如实返回 incompatible_message_id_domain，而不是未知错误或成功。
- 历史仍可按既有权限读取；“可读历史”与“可操作旧平台消息”分开。

## 5. 能力模型与诚实降级

能力至少区分三件事：后端协议声明、当前连接可用状态、当前用户/route 是否有权限。权限仍由现有治理层计算，不让 profile 授权。

建议能力描述：

```js
{
  name: 'message.image.send',
  support: 'supported', // supported | unsupported | unknown
  scopes: ['private', 'group'],
  evidence: { backendVersion: '待锁定', source: '官方文档或夹具' },
  constraints: { /* 已核实的格式/大小/场景限制 */ }
}
```

连接未就绪、账号离线、停用、风控等是运行状态，不修改成“协议不支持”。验证程度单独记录（文档/合成/真实），不要把文档声明显示成真实联调通过。

| 能力 | NapCat | LLBot | Lagrange.OneBot |
| --- | --- | --- | --- |
| 文本私聊/群聊 | 保留现有实现 | OneBot 基础目标，待版本验收 | OneBot 基础目标，待版本验收 |
| 图片收发 | 保留现有链路 | 验证消息段及图片输入格式 | 验证消息段及图片输入格式 |
| 引用/自身撤回 | 保留现有门禁 | 验证 ID 域、API 结果 | 验证 ID 域、API 结果 |
| 通知/好友请求 | 保留现有处理 | 按事件类型逐项核实 | 按事件类型逐项核实 |
| typing/poke/reaction/history | 现有扩展，不保证所有版本 | 默认未知，不继承 NapCat 声明 | 默认未知，不继承 NapCat 声明 |
| 音频 | 保留现有支持边界 | 编码/文件传递待核实 | 编码/文件传递待核实 |
| 空间 | 现有 Edge，有明确限制 | 默认不可用，待专门证据 | 默认不可用，待专门证据 |

### 5.1 媒体与空间

图片仍走 ResourceAuthority，发送前 hydrate；不把本机绝对路径当成外部后端也能读取的路径。base64、URL 或上传方式按具体后端证据选一种，不能失败后随机换写入方式。

语音不能因 OneBot 有 record 段就宣布兼容。当前 WAV 范围与后端编码要求可能不同；没有兼容证据就关闭对应输出，不自动安装转码器。付费生成前先检查当前目标实例能力，防止生成成功却无法发送。

空间保持唯一 Qzone Edge。将它依赖的 NapCat 特有动作、Cookie 获取及账号上下文封装为可选 provider；LLBot/Lagrange 没有证据时不开启。Cookie 限现有允许的内存边界，不加入公开状态、配置、日志或实例导出。账号切换必须丢弃旧会话缓存，不能拿旧 Cookie 给新账号使用。

## 6. 生命周期、切换与发送结果

### 6.1 状态与启动

建议最小状态：disabled、connecting、transport_connected、account_verifying、ready、degraded、stopping、stopped。实际字段尽量复用现有 adapter.status，避免重复状态机。

- WS open 只说明传输连接成功，不代表 QQ 在线。
- 通过受控只读状态/登录信息核验账号，再授予活动 owner。
- 不通过发一条测试消息来自动探测能力。
- 连接失败仅执行现有有界退避，不自动启用其他后端。
- stop 必须取消重连计时器、失效旧 generation、清理监听；一个实例失败不停止其他实例的正常 Promise 链。
- 同进程无法隔离无限循环、OOM 等，本文不承诺进程级故障隔离。

### 6.2 人工切换流程

1. 管理面显示旧实例、目标实例、预期账号及能力差异；由用户确认。
2. 暂停该账号新动作，不停止其他账号；取消仍可取消的 pending 工作。
3. 已进入 transport 的发送等待真实结果或原超时边界，按事实记录 sent/failed/unknown；不把 abort 当未发送。
4. 停止旧实例，撤销 owner；旧回调仍只能落原 attempt，不能更新新连接。
5. 启动目标、核验同一账号、授予新 owner，刷新能力与必要的内存会话。
6. 只接纳新工作。旧 unknown 不补发；旧排队任务不自动迁移或换后端执行。

目标连接失败时保持账号停止/不可用，展示原因。回到旧后端也是一次显式操作，不做无声自动回切。首版切换可要求重启连接或应用维护窗口，不承诺热切换无缝无损。

### 6.3 发送语义

成功必须来自对应请求的明确成功回执，并满足该操作所需的真实消息 ID。socket.send 返回、echo 存在、retcode 缺失、响应解析失败均不能直接写 sent。

在实例/profile 边界区分：明确未发出、明确拒绝、已成功、不确定已受理。可重试性与受理确定性不是同一字段。发送后断线/超时保留 unknown，不在新实例重放。

仅连接重试可自动进行。用户可见写动作不能因为更换实现就获得额外重试机会。旧 Gateway 继续负责逐 unit 状态与 assistant 历史提交，Bridge 只返回可核验的传输事实。

## 7. 配置与管理面

### 7.1 配置草案

```json
{
  "bridges": {
    "instances": [
      {
        "id": "qq-primary-napcat",
        "module": "napcat",
        "enabled": false,
        "accountBinding": "primary-personal-qq",
        "transport": {
          "mode": "forward-ws",
          "url": "ws://127.0.0.1:3001",
          "token": ""
        }
      }
    ]
  }
}
```

这是拟议结构，不可直接复制为当前可用配置。预期 bot ID 在绑定步骤填写并保密展示；例子不含真实账号。三个 module 的 endpoint 可不同，不使用不同默认端口证明运行的是哪个实现。

第一版优先使用当前框架已有的正向 WS 客户端模式。LLBot 有官方索引依据；Lagrange 的模式与参数需 P0 核实。若锁定版本只有反向模式，再明确调整范围，不能在实现时悄悄新增公网监听。

配置复用现有 settings CAS、secret 保留/遮蔽和 debug 锁；不允许旧 config.onebot 与新配置同时成为两个写权威。兼容读取可投影出一个 legacy-napcat 实例，首次显式保存迁移后停止旧 owner，保留可解释的版本标记。不能双启动。

### 7.2 最小管理界面

在现有平台配置区域增加模块选择、实例列表、连接状态、预期账号校验结果和能力说明；不新造整套控制台。

- 保存与启用分离；新增实例默认禁用。
- 状态不输出 token、Cookie、原始请求头；URL 查询参数按秘密规则遮蔽。
- 禁用不删除历史；移除配置不执行文件删除或卸载 QQ 后端。
- 不开放任意 OneBot action 调试控制台。
- 自动备份沿用既有清单。新增配置/账号绑定元数据如需落库，需纳入现有备份恢复；秘密仍按现有规则脱敏、单独私密配置。

## 8. 分阶段实施与验收

阶段按依赖推进，不一次性让多个开发者修改同一 index/config/Gateway。每阶段只做自身必要的小样本和受影响测试；不默认反复跑全量或真实账号。实现阶段优先由原生 DeepSeek Flash max 编码/自测，主会话规划与一次必要新增边界核对，不为风格改写可用代码。

### P0：锁定接口与兼容基线

**产物**：三个后端的版本/文档证据表、连接模式、最小脱敏事件/响应夹具、能力表与未确认项。

**实现工作**：核对 LLBot 仓库归属与版本，核对 Lagrange.OneBot 的配置模式；从现有 NapCat 代码划分标准动作与扩展；确认 message_id 域与登录信息字段。拿不到证据就保留 unknown，不填猜测。

**验收**：
- 每个要启用的能力有具体版本、来源、请求/回执说明；至少覆盖登录信息、状态、私聊/群聊事件与发送。
- 明确三个实现的认证与 WS 方向；不把 Core 库当运行服务。
- ID 不安全整数、缺字段、成功/明确失败/超时的处理口径清楚。
- 无真实凭据进入夹具或文档。上游不能登录与本框架协议不兼容分开记录。

### P1：抽出 Bridge 边界，NapCat 行为不变

**前置**：P0 的 NapCat 基线明确。

**涉及模块**：现有 OneBotAdapter、normalize/shared、index、配置与平台状态；新增 registry/profile/manager 的最小实现。

**实现工作**：注入实例级配置；将硬编码 NapCat 扩展放入 NapCat profile；保持旧类/配置兼容入口。先支持一个活动实例，保留官方 QQ 原路径。

**验收**：
- 旧配置只启动一个 NapCat 实例，旧 route/identity/history 键不变。
- 私聊/群聊发送仍经过原 Gateway 与守卫，未出现第二套 commit。
- 既有 NapCat 事件样本、echo 关联、停止重连与一个发送不确定性样本通过。
- 新增未知后端不能自动获得 NapCat typing/poke/空间能力。
- 不做“为抽象而重写”的大范围源文件搬迁。

### P2：接入 LuckyLilliaBot 基础能力

**前置**：P1 与 LLBot 的 P0 证据。

**涉及模块**：LLBot profile、公共 transport、相关标准化差异、能力设置和使用说明。

**实现工作**：使用 OneBot 11 正向 WS，复用公共链路；只对真实存在的差异增加转换。图片输入格式与 ID 类型在 profile 边界处理。

**验收**：
- 脱敏夹具走真实标准化 → Ingress/Gateway 边界，私聊与群聊分别得到正确 route/actor/bot。
- 文本与图片消息段正确，真实成功响应产生 sent，缺失必需回执不伪成功。
- token 不进入公开状态；未知扩展调用被阻止且不尝试 NapCat action。
- 一次断线后的写请求不被自动重发。
- 未获真实联调授权时，结论只写“合成对接通过”。

### P3：接入 Lagrange.OneBot 基础能力

**前置**：P1 与 Lagrange 的 P0 证据；可在契约冻结后与 P2 分目录实现，但共享文件修改仍串行。

**涉及模块**：Lagrange profile、确有必要的标准化差异、配置示例和运行说明。

**实现工作**：连接外部 Lagrange.OneBot；不引入 C# 依赖到 Node 包，不复制 NTQQ 登录逻辑。仅实现锁定版本已确认的基础动作。

**验收**：
- 与 P2 共用同一基础契约样本，不复制一套发送/预算/历史实现。
- 登录账号、离线状态与协议不支持能分别显示。
- 私聊/群聊文本及图片按实际已确认格式通过；撤回/引用必须通过对应 ID 域样本才能启用。
- 真实后端未验证或不能登录时如实标注，不以另一个后端成功替代本项。

### P4：账号所有权、切换与兼容迁移

**前置**：P1；至少两个 profile 基础对接可用。

**涉及模块**：manager、index 后台 route/ready/发送闭包、必要的元数据扩展、配置 CAS、平台设置页、self-message 与旧 ID 操作边界。

**实现工作**：把捕获单一 onebot 实例的消费者改为按可信账号/目标解析；每个候选捕获目标与代次，不在发送时读取“当前默认”偷偷换目标。旧配置兼容迁移，旧回调不能串实例。

**验收**：
- 同一账号不能两个活动 owner；预期账号不符不能激活。
- NapCat → LLBot、LLBot → Lagrange 至少用一套可控切换样本覆盖 pending、inflight、unknown 三种边界，不需要穷举所有排列。
- 旧消息历史保留；不兼容 ID 的撤回/引用被明确拒绝。
- 切换不搬运私聊资料、不重放旧任务、不重复记录 assistant。
- 后台空间/晚安/回访等不能继续发送到已撤销 owner；真实在途按原 attempt 结算。
- 回滚有明确过程：停新连接、恢复兼容配置；若新增 schema，不能只 git checkout 假装数据也回滚。

### P5：最小管理体验与能力补齐

**前置**：P4；如用户最急需基础聊天，可以先交付 P4，不等待所有扩展。

**实现工作**：能力矩阵与状态说明、实例启停、不可用原因、安装/切换文档。按实际需求逐项核实语音、历史、通知、互动与空间，不将所有扩展作为统一阻塞项。

**验收**：
- 设置界面可选择三个模块，默认禁用新实例，CAS 冲突不覆盖别人修改。
- 支持、连接可用、当前允许、验证程度分别呈现；旧 NapCat 名称不再出现在 LLBot 的能力标签中。
- 停用/移除配置保留数据与可审计引用；秘密不泄露。
- 每项扩展有独立能力门和至少一个必要的成功/不支持样本；空间缺失不阻塞普通聊天。

### P6：用户授权后的真实最小验收

**单独授权项**：启动后端、账号登录、接收真实消息及外发测试；不包含在当前文档任务或默认合成测试中。

建议只用一个指定账号、一个私聊对象和一个受控群：对用户选定的首个替代后端完成连接、文本、图片、停止、重新连接；若要声称三种后端均可运行，再逐个记录各自结果。不默认进行付费 AI、空间发布或长时间压力测试。

**验收记录**：操作系统、后端版本、连接模式、账号脱敏标识、时间、通过/失败/未测、限制与回退办法。API 返回成功不是对方已读证明。若协议层成功而真实 QQ 未收到，应保留两层观察，不能修改历史抹掉不一致。

## 9. 最小检查与交付规则

- P0–P5 用共用契约夹具加少量后端差异样本，优先复用现有测试，不为每模块复制全项目测试集。
- 基础必测：账号/路由正确、能力不串用、成功与 unknown 区分、停止旧回调、切换不重发、权限守卫不绕过。
- 不新增每条消息的模型判定、不新增周期探测写动作、不默认建设大型基准/故障矩阵。
- 阶段提交附涉及路径、必要测试结果、未验证项、配置兼容说明；docs 与代码一起维护。
- 实施前按项目要求完整备份；真实数据根操作与恢复另授权。本文编写前保存的是 Git bundle，只覆盖版本历史，不是含未跟踪数据的完整运行备份。
- 代码验收与真实可用验收分开；没有真实授权，不用“全面可用”“无缝切换”“所有功能兼容”等措辞。

## 10. 风险、开放问题与开工出口

| 问题 | 当前决策/后续动作 |
| --- | --- |
| NapCat 当前失效的具体原因未知 | 不阻碍模块边界设计；不推断 LLBot/Lagrange 一定不受同一平台变化影响 |
| 上游版本/维护/登录可用性未核实 | P0 固定版本证据，真实结果由 P6 给出；不可用时保留模块并标限制 |
| Lagrange 具体 WS 配置未取到正文 | P0 阻塞该后端的具体配置承诺，不阻塞现有 NapCat 抽象工作 |
| 用户需要哪些扩展同步上线 | 建议基础聊天优先；空间/语音/互动按证据开放，若必须同步恢复需调整阶段出口 |
| 多实例还是多个账号同时运行 | 先同账号人工切换，后多账号；不能把“配置列表存在”当多账号业务已正确接线 |
| 消息 ID 跨后端不稳定 | 保留域及原始 ID，禁止无证据旧消息操作，不承诺自动历史回灌去重 |
| 上游许可与再分发 | 只对接独立服务，不捆绑二进制；将来若复制代码/打包分发，另核许可与署名 |

建议开工范围先冻结 **P0 + P1 + 首个可用替代后端的 P2/P3**，随后完成 P4，避免等全部扩展成熟才恢复聊天。用户要的三个模块仍是整体目标，不能因为先接一个就把另一个悄悄取消。

本文交付不自动启动实施，不自动派发编码子代理，不启动真实 QQ、不 push。下一次实施确认应明确首个替代后端优先级、基础功能范围，以及是否允许 P6 的真实最小联调。

## 11. 实施进度（P0 部分证据、P1–P5 已完成，2026-11-16；P5 记录 2026-11-17）

本节只记录已经发生的代码与合成验证，不改变前文方案；详细接口与交接见 `docs/BRIDGE-IMPLEMENTATION.md`，P4/P5 另见 `docs/BRIDGE-IMPLEMENTATION-P4.md` 与 `docs/BRIDGE-IMPLEMENTATION-P5.md`。

### 11.1 已完成

- P1 新增静态 Bridge 边界：`src/bridges/contract.js`（能力三态与 profile）、`napcat.js`（保留现有 NapCat 扩展声明）、`placeholders.js`（P1 时 LLBot/Lagrange 全 unknown 占位，P2/P3 已改为兼容 re-export）、`registry.js`（固定三模块注册）、`manager.js`（旧 `config.onebot` 投影为唯一活动实例）。
- P2/P3 新增 `src/bridges/onebot11.js`（OneBot 11 标准最小 profile 工厂）、`luckylillia.js`、`lagrange.js`；registry 把两个替代后端标为 `implemented: true`，transport 为 forward-ws + bearer；manager 增加显式单实例投影 `projectExplicitBridgeInstance` 与 `moduleId/instanceId/instanceConfig` 构造入口，默认无参仍是 legacy NapCat。替代后端能力仅声明账号核验、私群文本/图片与共享标准输入；typing/poke/reaction/qzone 不支持，recall/history/friend-request 未知，不继承 NapCat 扩展。
- `src/adapters/onebot.js` 接受可选 `profile`、`moduleId`、`instanceId`、`instanceConfig`；未注入时仍默认 NapCat profile 与旧 `config.onebot` 读取路径。传输、队列、echo、发送门与守卫未复制。
- `src/index.js` 改为由 `createBridgeManager(...)` 产生唯一 OneBot 客户端；启动、重连、`/api/status`、shutdown 走 manager，其余业务消费者继续持有同一 adapter。
- 旧 `platform: "onebot"`、`namespace: "default"`、route 五元组、去重键、`send_private_msg`/`send_group_msg` 与 NapCat 扩展动作保留。
- 账号核验：management 投影的 legacy 实例要求先只读 `get_status` 再只读 `get_login_info`；核验前 `ready=false`、入站事实丢弃、非只读动作拒绝；预期账号不符进入 `account-mismatch` 且不激活。WS open 本身不等于 ready。
- 停止/重连递增代次；旧 socket 回调按 `connectionGeneration` 忽略。发送超时保持 unknown、不自动重发；成功回执只产生一次请求。

### 11.2 验证结果（仅合成假 socket）

- `node --test test/bridge-p1.test.js`：6/6 通过（旧键单实例、能力不串、核验前后状态、账号不符、成功/超时不重发、旧代次隔离与 disabled）。
- P2/P3：`node --test test/bridge-p1.test.js test/bridge-p2-p3.test.js` 11/11 通过；覆盖两个 profile 的 Bearer、账号核验、私群文本/图片、未知扩展零请求、显式新实例默认 disabled 且不回落旧配置、预期账号不符不投递/不发送。首败为测试误把 `routeKey()` 返回的 JSON 字符串当数组比较，已修正测试。
- 直接受影响旧样本：`test/adapters.test.js` 23/23、`test/gateway-interactions.test.js` 3/3、`test/typing.test.js` 8/8、`test/gateway-correction.test.js` 8/8；改动文件 `node --check` 通过。
- 未运行全量测试，不把上述子集当作全项目或真实可用证明。详见任务目录 `.harness/bridge-implementation/P0-P1/self-test.md`。

### 11.3 P4 已完成（2026-11-16，仅合成假 socket）

P4 代码边界已按批准范围实现，详细接口、配置 schema 与调用方式见
`docs/BRIDGE-IMPLEMENTATION-P4.md`；本节只记录实际发生的事实。

- 新增 `src/bridges/account-lock.js`：以 `namespace:真实账号` 为键的进程内所有权锁，键不包含
  `moduleId`，跨模块重复启动不能绕过；adapter 在真实 `get_login_info` 核验后认领，停止/关闭释放。
- 新增 `src/bridges/fleet.js`：`config.bridges.mode="managed"` 时按实例创建真实
  `OneBotAdapter`，提供实例列表/状态、`startInstance`/`stopInstance`、人工 `switchTo`、
  `canServe(route)`、`qzoneAdapter()`、配置生效视图。managed 空列表/全停用不会回落旧
  `config.onebot`；新实例默认 `enabled:false`。
- `src/adapters/onebot.js` 增加创建时目标 `{instanceId,moduleId,namespace,accountId,generation,epoch,domain}`、
  `fence()/drain()`、成功发送 raw ID 记录、跨 ID 域撤回拒绝、连接代次/进程 epoch 状态；
  旧回调只能结算原 attempt，unknown 不重发。
- `src/config.js` 新增 `bridges` 配置与校验；`legacy` 只读旧 `config.onebot`，`managed`
  完全忽略旧 onebot；公开状态/配置脱敏 token，空白 token 保存时按 instanceId 保留，继续复用
  现有 CAS 保存队列与版本冲突。
- `src/index.js`：后台空间改用 `bridges.qzoneAdapter()` 精确 target；`isPlatformReady`
  改为按 route 的 `bridges.canServe(route)`；配置变更触发 `bridges.reconcile()`；
  fence 钩子取消该账号待合并批次，owner 变更使空间会话失效并刷新 route。
- `src/chat-exit.js`/`src/follow-up.js` 把人工作者创建时的 target 持久化为 `bridgeTarget`；
  managed 下旧任务缺 target 或被停用/换代后，在生成/发送前保守跳过，不投到新 owner。
- `src/qzone-web.js` 增加会话 scope 与 Cookie `uin` 账号校验，账号/代次变化使旧会话失效；
  `src/gateway/self-message.js` 用实现域 `platformEventId` 对账，原始平台 ID 只保留在
  `metadata.rawPlatformEventId` 供追溯；非 NapCat 回执也写入实现域 ID，NapCat 历史 raw 回执不变。
- 验证：`test/bridge-p4.test.js` 6/6；P1/P2-P3 11/11；`test/adapters.test.js` +
  `test/config.test.js` 31/31；直接相关 gateway/follow-up/qzone 12 个文件 108 通过/0 失败/
  16 旧跳过；`test/message-batcher.test.js` 20/20；11 个产品改动文件 `node --check` 通过。
  未运行全量测试。真实 LLBot/Lagrange/NapCat 连接、登录、外发与真实空间 Cookie 仍未验证。

### 11.4 P5 已完成（2026-11-17，仅合成/直接 handler）

P5 管理界面、CAS/debug 锁、脱敏与业务失败提示已接入现有设置页/API。此前一次 P5 尝试在写入阶段
被范围权限拒绝而停止，未留下可复用验证结论；本次接管原 4 个未验证文件，修复
`public/bridge-helpers.js:1–2` 的具名导出缺失（唯一产品编辑），其余三个产品文件只做核对、测试与
语法检查，未重写。详细见 `docs/BRIDGE-IMPLEMENTATION-P5.md`。

- 新实例默认 `enabled:false`；managed 空/全停用不回落 legacy；声明启用、运行、就绪、owner、
  账号核验、连接与能力分开呈现。
- 设置 PATCH 继续用 `src/config.js` 的 expectedVersion CAS 与既有 debug 锁；409 后前端重新读取
  并让用户确认；空 token 按 instanceId 保留，星号遮敏归一为空，公开配置剔除 token。
- start/stop/switch 按 manager 真实 `ready/running/status` 判成功；HTTP 200 不等于业务成功，
  失败原因保留且不重放 unknown。
- 验证：`test/bridge-p5.test.js` 5/5；`test/config.test.js` 8/8；4 个 JS 文件 `node --check`
  通过。未启动应用/浏览器/真实后端，未做 TCP 监听，未跑全量。

### 11.5 仍未完成 / 仍为 unknown

- P0 外部证据未补齐：LLBot 仓库归属与版本、Lagrange.OneBot 具体 WS 配置/版本、官方文档正文均未取到；不是“三后端 P0 全通过”。
- P2/P3 代码边界已实现，但真实 LLBot/Lagrange 连接、登录、消息 ID 与发送回执未验证；P0 版本/配置正文仍 unknown，不能宣称替代后端可用。
- P4 代码边界已实现，但真实后端切换、真实账号在途结算、后台晚安/回访的实际运行、
  真实空间 Cookie 失效与人工回滚演练仍未验证；P6 真实账号与外发未做。
  P4 没有自动故障转移、历史回灌、跨后端 ID 映射或同账号双活；人工切换仍是显式操作。
- P5 管理 UI/CAS/脱敏已实现并有合成与直接 handler 证据，但真实浏览器 DOM、完整 index 启动、
  真实后端账号核验/切换/停用与页面交互仍未验证；不把 `node --check` 当浏览器或真实后端通过。
- 真实 NapCat/LLBot/Lagrange 连接、登录、消息 ID 与发送回执均未验证；真实账号探测与安装不属于本阶段。

### 11.6 FINAL-FIXES 收敛（2026-11-17，仅合成假 socket）

本节只记录本轮针对唯一 review 的 F1–F4 修复与合成证据，不扩大产品范围。

- F1 连接代次：普通断开后的自动重连现在创建新连接代次；创建旧工作捕获的
  `{instanceId,moduleId,generation,epoch,...}` target 在重连后返回 `ONEBOT_TARGET_STALE`，
  不会把旧工作发到新连接。进程级 `epoch` 与消息 ID 域不变，旧 RPC 仍按原监听/原超时
  结算或进入 unknown，不迁移、不重放。
- F2 实现域：非 NapCat 的发送回执返回实现域 `messageId`（`moduleId:accountId:raw`），并在
  `raw_message_id`/`data.raw_message_id` 保留原始平台 ID 供追溯；NapCat 继续返回原来的 raw
  回执形状。内部送达账本、内存回执与 `message_sent` 分类使用实现域 ID，只有实际 OneBot
  API 调用使用 raw；同一 raw 数字在不同实现之间不会互相命中。既有 NapCat 路由、历史与
  原始回执不改写。
- F3 模式生效：`bridges.mode` 发生变化而进程仍以旧模式运行时，管理面返回
  `requiresRestart:true`、`configuredMode`、`effectiveMode` 与 `restartMessage`，并把
  `ready` 置 false；旧模式的 adapter/fleet 进入围栏，拒绝新的发送/空间发布/实例操作，
  已发出 RPC 由原连接结算或超时（unknown 不重放）。保存成功只表示配置已落盘，不表示
  热切换生效。设置页显示“保存的/生效的”模式及待重启提示。
- 手动重启步骤：在维护窗口停止 bot-clotho 进程，再按正常方式启动；OneBot 后端与真实
  账号登录仍由运维完成。重启后打开管理面确认 `effectiveMode` 与保存的 `bridges.mode`
  一致、`requiresRestart:false` 且实例 ready，再恢复业务。不要依赖热重载插件或自动
  重建 manager。
- F4 空间发布目标：`QzonePublisher` 在创建发布工作时捕获可信 target，异步 `beforeSend`
  之后仍把该 target 传到 `QzoneEdge.publish`，并在最终 `send_qzone_msg` 前由 adapter/
  handle 再次校验实例、模块、账号、连接代次与 epoch。target 失效时拒绝或如实结算，
  不在发送时重新选择 provider，不从用户请求 body 取得目标。`QzoneWeb` Cookie/uin 继续
  绑定实例/连接代次/真实账号 scope；同一账号的读取、评论父级、来源与受众门保持不变。
- 合成验证：新增 `test/bridge-final-fixes.test.js` 4/4（F1–F4）；既有
  `test/bridge-p4.test.js` 6/6 回归通过；上述改动 JS 文件 `node --check` 全部通过。
  未运行全量测试，未启动应用/浏览器/真实后端，未做 TCP 监听，未连接真实 QQ/空间，
  真实 LLBot/Lagrange/NapCat 行为与版本仍未验证。详细命令、退出码与偏差见任务目录
  `.harness/bridge-implementation/FINAL-FIXES/self-test.md`。
