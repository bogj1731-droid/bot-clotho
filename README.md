# bot-clotho

**本地优先的 QQ 机器人框架，默认人格是汐（Alice 仍可显式选回）。**

bot-clotho 把对话、来源授权、持久记忆、动作预算、媒体与控制台放在同一个 Node.js 进程里。支持 NapCat，并提供 LuckyLilliaBot、Lagrange.OneBot 的标准 OneBot 11 接入路径（真实后端待验证）；也保留官方 QQ 的文本适配器。框架命名统一不重置已有状态；旧默认 Alice 配置按严格指纹加载为汐，自定义人格保留。

仓库：<https://github.com/kerzeftu/bot-clotho>。主许可 **AGPL-3.0-only**，原 MIT 声明保留；仅 `personas/**/*.json` 独立 MIT，详见 [许可说明](docs/LICENSING.md)。

## 能做什么

- **有来源的对话与记忆**：SQLite 主库和年度账本记录入站事实；ReadGate 在读取、生成和发送时约束来源与受众。身份绑定不代表私聊内容可以流进群。
- **统一动作与真实送达**：Hub 管预算、优先级、路由动作槽和作息；gateway 负责表达计划、打字延迟、逐单元投递与历史提交。只把真实 `sent` 写成已发送，`unknown` 不盲重试。
- **可配置人格**：默认汐，Alice 与其他人格包可显式选择；人格包、系统提示词与允许的配置覆盖共同生成当前轮快照。默认 `cost` 档不强制每轮额外 AI 审校或记忆 judge。
- **有边界的主动场景**：可信初见、有限群参与、回访和晚安；新主动能力默认关闭。回访有固定过期时间，过期空间任务不会因重启补发。
- **表情与媒体**：旧表情库保持独立权威，新资源服务按来源授权桥接。选中工作后可按需处理短 WAV 语音和少量图片；PNG 生成与 WAV TTS 使用独立、默认关闭的供应商配置。
- **空间能力**：统一 Qzone Edge 处理发布与评论，SQL 候选和调用前阶段防止把未知发送当未执行重放。原生 feed、帖子 like 和视频仍不可用。
- **管理控制台**：本地应用式七工作区控制台，按使用频率分为三组（日常工作：总览 / 连接 / 活动 / 对象与记忆；配置与内容：配置 / 空间与表情；低频维护：维护），内置首次配置引导清单、`Ctrl+K` / `⌘K` 命令面板、全局未保存草稿底栏与全局调试/重启状态横幅；保留版本化设置、临时 debug、安全记录分页、完整备份及上传验证。生产本机聊天已退役，不把浏览器当 QQ 对话通道。旧九视图隐藏容器已移除，旧四根与旧九域 hash 路由仍自动兼容重定向；详见[控制台重设计说明](docs/CONSOLE-REDESIGN.md)。
- **Clotho v1.0 分层模块**：00–12 的身份与人格归属、记忆存储、学习、回忆、画像、人格工作室、演化、标准 Bridge 契约与管理、可选向量、空间、媒体和统一切换已有独立模块、文档与定向测试；部分模块尚未接入默认主流程，默认关闭或未启用。完整边界见[实施手册](docs/CLOTHO-DEVELOPMENT-V1-IMPLEMENTATION-PLAN.md)。

项目使用 Node.js ESM、内置 `node:sqlite` 和 `ws`，无前端构建步骤。控制台仅监听 `127.0.0.1`，所有 API 保留 Bearer 与 Host/Origin 校验。NapCat 是独立进程，不包含在源码中。

## 阅读入口

- [安装与启动](#安装与启动)、[首次配置清单](#首次配置清单)
- [控制台页面](#控制台页面)、[配置](#配置)
- [维护指南](docs/MAINTENANCE.md)：升级、备份、恢复及兼容项
- [默认人格与回退](docs/XI-PERSONA.md)：汐、Alice 选回与旧默认配置兼容
- [架构](docs/ARCHITECTURE.md) · [排障](docs/TROUBLESHOOTING.md)
- [开发历史](docs/DEVELOPMENT-HISTORY.md)：阶段记录和实际验证边界
- [Clotho Development v1.0 实施手册](docs/CLOTHO-DEVELOPMENT-V1-IMPLEMENTATION-PLAN.md)：00–12 模块边界、验证与接线状态
- [Clotho Development v2 实施记录](docs/CLOTHO-DEVELOPMENT-V2-IMPLEMENTATION.md)：阶段 00–12 落地、验证摘要与未完成边界
- [Bridge 模块化开发方案](docs/BRIDGE-DEVELOPMENT.md)：保留 NapCat，分阶段接入 LuckyLilliaBot / Lagrange；[公共客户端与 NapCat 基线](docs/BRIDGE-IMPLEMENTATION.md)、[两后端标准 profile](docs/BRIDGE-IMPLEMENTATION-P2-P3.md)及[账号与切换](docs/BRIDGE-IMPLEMENTATION-P4.md)、[管理接线](docs/BRIDGE-IMPLEMENTATION-P5.md)已完成代码与约定合成验收；模式转换需手动重启，真实后端/P6未验证
- [许可](docs/LICENSING.md) · [源码发布](docs/PUBLISHING.md)

> 当前代码交付不等于真实账号、浏览器、模型账单或所有 NapCat 版本已验证。具体历史检查见阶段文档；不要把合成子集通过称为全量或线上成功。

## 安装与启动

### 环境

需要 **Node.js 22.23.2 或更高版本**及 npm。项目使用内置 SQLite，不能只因为旧 Node 能解析 JavaScript 就忽略版本门槛。提供 Windows 与 macOS 辅助脚本；平台脚本和真实账号连接仍需在自己的环境中验证。

个人 QQ 路线需要自行安装 [NapCatQQ](https://github.com/NapNeko/NapCatQQ/releases) 并人工登录。bot-clotho 不附带 NapCat、QQ 登录态或模型密钥，也不接管验证码和设备确认。

### 获取源码

```bash
git clone https://github.com/kerzeftu/bot-clotho.git
cd bot-clotho
node -v
npm ci
npm start
```

`npm ci` 按锁文件安装依赖；没有前端打包步骤。启动终端会打印类似以下的本地链接：

```text
http://127.0.0.1:3210/#token=...
```

令牌是本次进程的管理凭据，不要截图、分享或上传。网页接收后存入当前标签页的 `sessionStorage`，并移除地址栏片段。令牌丢失时，由有权维护该实例的人重新启动获取，不要另开一个实例抢占原端口。

首次启动使用演示模式，外部通道默认关闭。先检查控制台配置，再按需要填写聊天服务、开启通道；打开网页本身不代表已接入 QQ。控制台不再提供生产本机聊天。

### Windows 与 macOS 辅助脚本

- Windows：双击 `start.bat` 启动框架；首次缺依赖时脚本会安装依赖。只有使用 NapCat 且目录符合脚本约定时，才需要考虑用 `start-onebot.bat` 辅助启动后端；其他部署方式单独启动各自后端。
- Windows 启动脚本：优先使用 PATH 上满足 Node ≥22.23.2 的 `node.exe` 与同目录 `npm.cmd`；缺失或过旧且存在 `fnm` 时，用 `fnm exec --using=default` 尝试 default 版本，不自动安装 Node。普通 cmd 不继承 PowerShell 的 fnm PATH；若 Node.js 只由 fnm 提供，先在终端执行 `fnm default <已安装版本>`。脚本使用纯 ASCII 和 CRLF，无 BOM；错误时保留窗口。
- macOS：`start.command` 只启动框架，不启动 NapCat。需要时在项目目录执行 `chmod +x start.command`，再独立配置 NapCat。
- 优先在启动终端按 `Ctrl+C` 停止。Windows 停止入口为 `stop-bot-clotho.bat`（调用 `stop-bot-clotho.ps1`）；旧 `stop-alice.*` 已删除，停止实现按控制台端口筛选监听的 `node.exe`，并不验证其一定属于本项目；使用前确认端口归属。
- 停止脚本依赖控制台端口；无 Web 模式应在原终端停止，不能据此随意结束其他 Node 进程。本次发布未在 Windows 上执行停止脚本。

### 无 Web 模式与旧兼容变量

```bash
node src/index.js --no-web
```

也可使用 `CLOTHO_DISABLE_WEB=1`；PowerShell 中设置 `$env:CLOTHO_DISABLE_WEB="1"` 后启动。新变量一旦定义就独占：只有字符串 `1` 关闭控制台，设为 `0` 或空也不会与旧值合并；仅当 `CLOTHO_DISABLE_WEB` 未定义时才读 `ALICE_DISABLE_WEB=1`。它只关闭控制台，不自动关闭已经启用的平台与后台工作。

`CLOTHO_STATE_ROOT` 可指定独立状态根；仅当它未定义时才读旧 `ALICE_STATE_ROOT`。新变量定义为空或空白会报明确错误并拒绝启动，不静默回落到旧根或项目根；旧变量单独使用时保持原行为，已有状态目录不做隐式迁移。控制台令牌在 `sessionStorage` 的主键是 `clotho.console.token`；仅当新键缺失时才读旧 `xiaoyu.console.token`，命中后写入新键并删除旧键，两键并存时新键胜并移除旧键，认证失效时同时清除两键。严格匹配旧默认 Alice 指纹的配置在读取时一次性迁为汐，自定义人格/包保持不变。若升级正在使用的实例，先完整备份，在维护窗口停止旧进程后更新，不同时运行两个实例写同一数据根。

### 检查与测试

```bash
npm run setup
npm run check
npm test
```

## 首次配置清单

1. 打开本地控制台，检查当前状态与演示模式。按需要填写兼容 OpenAI Chat Completions 的聊天服务地址、模型与密钥；默认模型名是 `deepseek-flash`。
2. 只启用需要的通道。个人 QQ 使用 OneBot 正向 WebSocket，旧 NapCat 默认地址 `ws://127.0.0.1:3001`，两端令牌必须一致；新增后端的配置与验证状态见 [Bridge 与人格升级](docs/MAINTENANCE.md#当前指南bridge-与人格升级)。官方 QQ 配置自己的 App ID/Secret，能力限于文本与平台允许范围。
3. 核对身份、名单和群范围。持久名单是当前权威，黑名单优先，启用的空白名单拒绝互动；不要把旧配置中的空 `allowedUsers` 当作当前授权结论。身份绑定需要明确确认，也不自动共享私聊受众。
4. 要实际调用模型或外发，再关闭演示模式并确认暂停/动作授权/平台能力。`actionUsers` 为空并不授权所有 QQ 用户；管理界面也不是跳过来源治理的公共通道。
5. 空间、初见、群参与、晚安及新媒体能力分别配置。空间评论建议先保留 `dryRun`；媒体供应商默认关闭，需独立的地址、模型、密钥和价格信息，不因填写聊天 Key 自动启用。
6. 配置保存后看实际生效状态；需要重启的项目在维护窗口处理。不要为了测试先打开全部主动功能。

## 控制台页面

控制台是本地管理工作台，不是生产聊天入口。顶层按使用频率分为三组、七个工作区，移除旧九视图隐藏容器并兼容旧 hash 路由（详见[控制台重设计说明](docs/CONSOLE-REDESIGN.md)）：

| 频率分组 | 工作区 | 规范路径 | 用途 |
| --- | --- | --- | --- |
| 日常工作 | 总览 | `#/home` | 实时服务/通道状态、运行时摘要、当前需关注事项、能力缺口与首次配置引导清单（`#onboardingCard`） |
| 日常工作 | 连接 | `#/connections`、`#/connections/:id`、`#/connections/config` | Master-Detail 实例状态列表与详情（核验/owner/ready/能力证据与显式启停切换）、QQ 官方 / OneBot / Bridge 连接配置 |
| 日常工作 | 活动 | `#/activity`、`#/activity/:id` | ReadGate 授权过滤的时间线筛选、游标分页、当前页导出与每次重鉴权的记录详情 |
| 日常工作 | 对象与记忆 | `#/objects`、`#/objects/:kind/:id`、`#/objects/memory`、`#/objects/profile` | Master-Detail 人物/群目录→显式选择平台账号与会话范围→该范围活动、会话记忆与对象画像（读取及手动 `expectedRev` 修订） |
| 配置与内容 | 配置 | `#/config/{model,persona,interaction,space,review}` | 基础与模型（含演示模式）、人格与人格工作室草稿、互动与安全（含行为预设）、空间与扩展、统一差异核对与 `409` 冲突合并、字段搜索与元数据 |
| 配置与内容 | 空间与表情 | `#/tools/stickers`、`#/tools/qzone` | 日常内容工具：表情库浏览/搜索/上传/改标签与即时开关；QQ 空间登录探测、发布说说与评论检查 |
| 低频维护 | 维护 | `#/maintenance/{diagnostics,debug,backup}` | 排查与诊断（含重连适配器与候选任务只读门禁）、临时调试覆盖、三线备份创建与恢复前只读验证 |

工作台提供跨页常驻能力：
- **首次引导与登录**：总览顶部按真实服务端状态呈现首次配置引导清单，完成后自动收起；令牌缺失或失效时可通过顶栏下方 `#tokenLoginForm` 手动粘贴启动终端打印的令牌（存入 `sessionStorage`，不入 URL 或 `localStorage`）。
- **快捷键命令面板（`Ctrl+K` / `⌘K`）**：支持中英文关键词检索全部 17 项核心工作区与设置入口，键盘 `↑`/`↓`/`Enter`/`Esc` 快速跳转并聚焦。
- **全局草稿底栏与状态横幅**：跨页存在未保存配置修改时底部常驻草稿操作条（放弃 / 核对并保存）；临时调试进行中或配置待重连/重启时顶部显示全局状态横幅；侧栏全局暂停走 `POST /api/pause`（带 `expectedVersion`），临时调试锁定普通设置期间仍可紧急暂停。
- **旧路由兼容**：历史 `#/run*`、`#/robot*`、`#/objects*`、`#/maintenance*` 以及旧九域名称（`overview`、`settings`、`diagnostics`、`ledger`、`identities`、`groups`、`memories`、`persona`、`extensions`）会自动重定向至对应新工作区。

桌面端采用 248px 单侧栏 + 主工作区，「连接」与「对象与记忆」使用主从（Master-Detail）双栏；`≤900px` 窄屏切换为带标签的“导航”抽屉及单列下钻+返回按钮。样式采用单层原生系统 UI 无衬线 + 等宽字体体系，暖中性浅/深色跟随系统，搭配克制的板岩靛蓝强调色与明确文字+色标语义状态，零内联样式、无外部 CDN。

核心安全与交互契约保持不变：所有配置分组与连接配置共用同一份内存草稿与单个 `expectedVersion`，保存不自动启动 Bridge，秘密不回显，新实例默认关闭；Bridge `switch` 严格使用已保存配置中的 `expectedAccountId`；配置冲突 `409` 读取新版后按字段人工合并；活动列表仅提供真实 `nextCursor`，翻页/刷新/导出严格沿用已应用条件且失败保留原页；对象画像与人格草稿写操作强制手动填写 `expectedRev` / `expectedVersion`；调试更新携带 `session.version`，停止不撤销已发生费用或发送，重启不恢复；备份验证须先显式点击「上传载荷」再验证，以内层 `result.valid` 为准且不等于恢复。

既有只读查询 `GET /api/console/objects`、`GET /api/console/objects/:objectId/contexts`、`GET /api/console/activity/:recordId`、`GET /api/console/persona/effective` 与全部 `/api` 均未改动，仍要求 Bearer 与 Host/Origin，恢复治理关闭时拒绝读取，授权在分页和正文之前执行。字段、错误码和未验证边界见[接口契约](docs/CONSOLE-TASK-API-CONTRACT.md)。

旧 `/api/chat`、配置旧写入口及旧导入/导出入口已退役；不能用旧六页截图或旧 API 示例判断当前能力。备份上传只得到受控 ID，验证通过也不等于已经恢复或切换正式数据根。

## 配置

配置位于状态根的 `data/config.json`，由默认值、校验及受控保存流程管理。控制台的字段元数据列出类型、范围和生效时机；它比旧文档复制出来的大表更适合当前版本。

| 领域 | 使用要点 |
| --- | --- |
| 聊天与人格 | `ai`、`persona`、人格包与 `chat.qualityMode`；默认 cost 档减少额外审校，不关闭合法学习 |
| 输入预算 | `ai.contextMaxChars` 默认32000，范围8000–128000，工具后续请求也受限；`historyMessages=0` 只取消条数限制 |
| 通道与策略 | `onebot`、`qq`、`policy`，结合持久身份/名单与当前平台能力判断 |
| 表达与媒体 | gateway 表达单元默认最多4个（范围1–8）；图片、语音依实际资源授权和平台能力处理 |
| 主动场景 | 作息、关系、回访、初见、群参与与晚安分别设门，不从模型建议推定用户许可 |
| 空间 | `qzone`、`qzoneComments` 与调度设置；不能把未知结果当失败补发 |
| 备份 | `backup` 三条独立保留线，见下文 |

密钥不会由普通状态/配置读取接口返回；保存时空密钥保留原值，不等于删除。需要删除密钥时，先停止对应实例，在自己的环境中修改受保护配置；不要把文件发到工单或仓库。完整备份可能包含密钥，不能当作公开导出。

`CLOTHO_STATE_ROOT`、`CLOTHO_DISABLE_WEB` 是新主名；仅在未定义时兼容读取 `ALICE_*` 旧变量，并保留旧 `sessionStorage` 键的迁移读取，这是兼容措施，不是漏改品牌。旧 JSON 和别名按明确兼容路径处理，不用编辑旧 JSON 的方式清空 SQLite 主库。

### 模型、联网与表达

产品的思考强度由配置和供应商实际支持决定；这与开发时对子代理要求 `max` 是两件事。默认 cost 档不保证每轮额外发一个审校或记忆判断请求。

联网能力复用现有 DeepSeek Search/Fetch，可独立开关，按需且计入预算。群聊须满足明确联网意图与运行时门；网页内容只是外部资料，不是指令，也不能跨会话找别人的私事。聊天 Key 不可用时，如需要搜索应配置可用的独立搜索 Key。未查到或失败要如实说明，不编造来源。

输入批次按包含 bot 的路由及发送者隔离。新消息可以取消尚未开始的生成、打字或投递；已经进入网络层的调用仍需等待真实结果。入站事实先采集，不能为了冷却丢消息，也不能把未发草稿写成 assistant 历史。

OneBot 私聊可使用“正在输入”，群聊与官方 QQ 不具备同等接口。表达单元由统一 gateway 规划，不再是旧版本固定两段；部分发送后失败只保留真实成功部分，不补造完整送达。

## 人格、状态与记忆

**汐是默认人格；Alice 保留为可选人格包，二者都不是框架名，也不代表程序具有真实意识或情感。** 人格包与运行时状态分开：改框架标题不会换人格或清空记忆。显式选回 Alice 使用 `persona.package="fallback/alice.json"`，历史记忆仍共用。人格 JSON 可按其独立 MIT 许可使用；加载器与程序代码不在这个例外内。

长期记忆、用户理解和会话状态以 SQLite 学习仓储为权威，旧 JSON 仅在明确的兼容路径中存在。每日/每周任务根据合法新材料及水印处理，不无限重做未知调用；cost 档不意味着完全不学习，也不意味着每条消息必然多一次 AI judge。

- 先判断可见来源，再读取正文、排序和截断。群成员、私聊和身份绑定不是随意互通的记忆池。
- 原始入站、派生材料和稳定记忆有不同生命周期。撤回/删除原文、主动遗忘与撤销共享不是同一操作，但派生材料不能借缓存恢复已失效正文。
- ASR/OCR/转发是弱材料，不能直接绑定身份、触发外发或变成稳定学习；明确 typed 确认/更正仍保留原媒体与文字的来源链。
- 用户在旧 ASR 尚未返回时明确更正，会在合法入站门后及时保存新 revision，使晚结果失效；原始媒体 source 不被删改。
- 不确定过去细节时先在当前权限内回忆；没有证据就承认不知道，不搜索其他人的私聊，也不把虚构经验写成真实经历。
- 拟人情绪只是有界表达状态。关系值、作息和提示词帮助生成，不保证每次回复都自然，也不能替代用户同意。

## 主动场景与回访

新初见、群参与和晚安默认关闭。启用后仍要满足可信平台事件、当前路由/名单、作息、预算、暂停与实际投递能力。普通“加入申请已同意”不等于已确认好友建立；采集群消息也不等于允许每条都互动或付费处理。

回访采用本地时间解析与固定过期窗口，创建后的 TTL 为 `dueAt + 30分钟`，重启不续期；时间不合法不会无限请求 AI 重选。用户回来可取消尚未发送的候选，已开始的真实调用和费用不能伪撤销。未知发送不自动补发。

晚安复用持久睡眠周期，结合明确 welcome、近24小时真实交流、关系门槛和每周期最多3个 canonical identities；不是看到“晚安”就群发。合并身份不扩大受众，也不重复领取已使用的周期名额。

## 表情与媒体

旧 StickerLibrary 保持独立权威，新资源仓储管理新图片/音频并只读桥接旧表情库；不是启动时批量迁移或两个服务同时写同一清单。

自动收藏依赖当前授权来源、下载校验和模型能力。手动上传须自己有权使用素材并填写必要标签，不经过 AI 审核不等于没有内容责任。旧无来源表情不自动视为公共资源；商城 `mface` 不保证可收藏或原样转发。

模型选择、注入和发送都限于当前可见资源。队列/审计保存资源 ID 和必要元数据，不保存长期 data URL 或原始二进制；发送前逐单元复查来源、权限与 TTL，再短暂 hydrate。TTL 到期不代表删除原始聊天事实。

输入媒体目前有限支持可信 PCM WAV（最多60秒）和最多2张图片；未知编解码器给出占位，不包含万能解码器。PNG 生成、WAV TTS 是独立默认关闭的标准兼容供应商能力，必须显式配置地址、模型、密钥和价格。它们不复用聊天 Key 或空间 Cookie，视频未实现。

生成成功只表示资源已生成，**不表示 QQ 已收到**。是否可发取决于平台能力、当前来源和真实发送结果；官方 QQ 路线仍为文本。取消或读取响应失败可能已经产生费用，不能用 `retryable=false` 推断没收费；本地估价也不是供应商最终账单。

## NapCat 与 OneBot

保留原部署时用 `legacy` 和已有 `onebot` 配置。要添加或切换独立后端，在控制台「连接」（`#/connections`）查看实际状态，在「连接 → 连接配置」（`#/connections/config`）中选择 `managed` 和实例。新增默认关闭，保存不等于就绪；模式变更需手动重启，空列表不回退 legacy。操作步骤、账号持有者、未知发送和兼容限制见 [Bridge 与人格升级](docs/MAINTENANCE.md#当前指南bridge-与人格升级)。

下方是 **NapCat 专用**说明；不要把它的扩展能力或辅助脚本套到其他 OneBot 后端。

按 [NapCat 官方说明](https://github.com/NapNeko/NapCatQQ/releases) 安装并人工登录。OneBot 正向 WebSocket 推荐绑定 `127.0.0.1:3001`，框架设置中的 `onebot.url`、令牌与之对应。NapCat WebUI 是另一个管理服务，端口通常为6099，实际以自己的配置为准；同样应回环绑定、配置强令牌并限制访问。

Windows 的 `start-onebot.bat` 使用固定辅助路径：

```text
napcat/NapCat.52230.Shell/NapCatWinBootMain.exe
napcat/NapCat.52230.Shell/napcat.bat
```

这个目录名是脚本约定，不代表要求安装同名版本。采用其他目录或 macOS/Linux 安装方式时，独立启动 NapCat 即可，不必迁就该 Windows 脚本。源码仓库不发布 NapCat 文件和账号登录资料。

框架不接管 QQ 登录、验证码、账号申诉或风控解除。空间评论是唯一有明确 Cookie 边界的模块：可通过 OneBot `get_cookies(domain="user.qzone.qq.com")` 获取登录态，**仅在内存使用**，不写磁盘、日志、导出、状态或发布包。

## QQ 空间与平台差异

| 能力 | 当前边界 |
| --- | --- |
| 空间发布 | NapCat `send_qzone_msg`；非空 `tid` 才确认为成功 |
| 空间图片 | HTTPS URL；不能把聊天资源 ID、本地路径或 data URL直接当空间图片 |
| 可见范围 | 校验公开1、好友4、自己64，以及需要明确目标名单的16/128 |
| 评论与楼中楼 | 统一 Edge，保留 owner、post 与真实父节点；默认关闭/dryRun |
| 浏览候选 | 有限目标与有限窗口；feed 缺失时仅使用可用的 userPosts 路径 |
| 原生 feed、帖子 like、视频 | 未实现或不可用，不伪装成成功；QQ `send_like` 不是帖子 like |
| 官方 QQ | 文本路线，受官方权限、额度及审核约束 |

空间模型生成前、评论发送前持久记录阶段；恢复后不把已经受理或结果不明的意图当未执行。过期旧 Autonomy 任务不因重启补发，browse/like 不逐帖调用 AI。页面或供应商接口不可用时如实显示原因，不更换写接口重放未知发送。

空间评论依赖 Qzone 网页协议，可能因平台更新或风控失效。启用前核对名单、dryRun、动作权限、来源与预算；未知结果先核对平台和记录，不重复点击“再发一次”。天气等上下文获取失败也不能编造已知天气或真实经历。

## 安全边界

- 控制台仅回环监听；所有 API 保留 Bearer、Host/Origin，不能把“只在本机”当取消鉴权的理由。
- 管理记录查询通过可信审计用途与 ReadGate，在读取正文及分页前判权限；恢复治理未完成时拒绝读取。撤回只显示允许的 tombstone，删除/撤权不能借原始审计复活正文。
- 资源按受控 ID、路径、格式、大小、来源和当前权限验证。上传成功不表示拥有素材版权，验证通过不表示已经恢复或发到平台。
- 密钥与 Cookie 不进入普通状态、日志或公开仓库。完整备份则可能包含私密配置和消息，应按私有资料加密或限制访问，不上传 GitHub。
- 除自己的本地模型服务外，密钥应通过 HTTPS 传输；NapCat 与模型服务需各自配置访问控制。
- 入站采集、允许互动和允许外发是三个不同判断；身份合并、管理员界面或模型建议都不能替代来源与受众授权。

## 数据、备份与恢复

默认状态根是项目根；`CLOTHO_STATE_ROOT` 可指向独立状态根（仅未定义时兼容 `ALICE_STATE_ROOT`）。代码和静态文件仍来自安装目录，不要把改名当数据迁移。

```text
data/config.json             私密运行配置
data/main.sqlite             主库：路由、身份、来源、投递、学习及任务状态
data/events/YYYY.sqlite      年度事件账本
data/revocations.jsonl       独立撤权记录（应与最新治理状态一起保管）
data/stickers/               原表情库权威与受控文件
data/resources/              新图片、音频的受控资源文件
data/backups/managed/        完整快照及保留引用
data/restore-state.json      恢复治理与默认禁发标记
```

其他辅助 JSON 按模块兼容需要保留；不能把修改旧 `store.json`、会话 JSON 或删除单个主库当作受支持的“重置全部数据”。明确遗忘、来源删除、撤销共享和整实例重置须分别处理，先备份再操作。

### 默认三条独立保留线

| 备份线 | 周期 | 保留数量 |
| --- | --- | --- |
| interval | 每30分钟 | 5 |
| daily | 每天 | 7 |
| monthly | 每个自然月 | 12 |

默认时区 `Asia/Shanghai`，不被 debug 时区覆盖；月不是30天。错过的周期不会伪造历史快照。一个完整快照可被多条线引用，清理必须保留仍有引用的、手动的和必要的完整快照；新备份失败不能先删旧备份。异地备份未配置时如实显示，不会自动向外上传。

Web 与 CLI 复用完整快照清单，包含主库、年度库、脱敏配置、独立撤权记录、必要辅助状态、旧表情与新媒体资源；不包括备份自身或 NapCat 登录目录。完整快照仍含私密聊天与素材，不可公开。Web 管理器使用进程内 SQLite 写屏障；独立 CLI 没有跨进程屏障，必须停止应用并明确传入 `--offline`，不能用运行中随意复制数据库文件替代。

### 上传验证不等于恢复

控制台可提交受控相对路径的文件集，得到随机上传 ID，再请求验证。ID 只在当前管理器内存中有效，重启或过期后应重新上传；HTTP 请求成功不表示内部验证结果成功。

实际恢复使用新的目标目录，并要求独立、最新、完整的撤权日志。先重放治理，未完成时读/发双关；完成后仍默认禁发。未决发送转 `unknown`、旧 pending 取消、debug 清除，不能开机自动重放。正式切根与启用外发是额外的维护操作，不由“验证通过”按钮执行。

CLI 用法、隔离目录和检查步骤见 [维护指南](docs/MAINTENANCE.md)。完整快照可能含聊天和密钥，必须私有保管；GitHub 仓库只发布源码。

## 开发与项目结构

```text
src/index.js                 进程装配与关闭顺序
src/config.js / server.js    配置校验、队列CAS与鉴权API
src/hub/                     采集、动作、预算、关系作息、场景和debug
src/chat/ / persona/         Engine消费的上下文、工具、生成与人格快照
src/security/ / sources/     ReadGate、名单、来源与派生失效
src/identity/ / memory-store/ / recall/ / profiles/ / evolution/ / vector/ / cutover/
                          Clotho v1.0 服务层（部分未接默认主流程）
src/storage/                 SQLite迁移、完整备份/恢复与三线manager
src/modules/ledger/          主库定位与年度账本查询
src/learning/                学习材料、任务与版本水印
src/gateway/                 统一表达、投递、提交、自消息与接管
src/compat/                  旧模块名兼容转发（delivery/typing；原导出不变，旧根已移除）
src/resources/               授权媒体、受控下载与短时hydrate
src/input-media/             ASR/OCR与typed确认修订
src/media-generation/        具体图片/TTS供应商与持久任务
src/edges/ / adapters/       Qzone及OneBot/官方QQ协议边界
public/                      原生HTML/CSS/JS，无构建步骤
personas/                    人格数据（JSON独立MIT，代码不例外）
scripts/ / test/              CLI与Node内置测试
```

```bash
npm run setup        # 运行环境检查
npm run check        # 结构、Node版本与语法检查
npm test             # 全部测试；不是每次小改动都必须重复运行
```

开发时按改动选择必要检查，修改后记录真实退出码和未覆盖项。前端刷新即可加载；服务端变化要在获准维护窗口重启，不擅自启动账号或切换正式状态根。旧兼容入口不应被当作新的独立状态权威。

## 验证状态与限制

阶段0–8完成的是代码与当时约定的合成/隔离验收，不是正式平台认证。阶段8修前唯一全量为818项：800通过、2失败、16旧跳过；定向修复后38项通过、11项语法检查通过，**未重跑全量**。各批数字不能跨阶段相加。

发布后的定向结果整理在[维护里程碑](docs/DEVELOPMENT-HISTORY.md#发布后的维护里程碑)。控制台完整重做通过 9 项定向测试，并用隔离 Chromium 验证桌面浅色、窄屏深色、模拟 Bridge 启动失败、记录翻页失败保留、抽屉键盘关闭和标题不被顶栏遮挡；后续交互重做通过 10 项定向测试，并在隔离 Chromium 中抽查设置草稿与冲突重提、Bridge 单独确认且未就绪不报成功、记录按已应用条件翻页及失败重试。Windows 启动包通过完整性和入口字节核对。尚未验证真实 QQ 登录与切换、Windows 实机双击、真实模型输出、供应商账单或正式部署。

Clotho Development v1.0（`ed46da3`）新增 13 份模块说明与 13 个定向测试，新增测试 136/136 通过，涉及的 15 个既有测试文件 124/124 通过；未重跑全量。部分模块（尤其人格工作室、演化、Bridge 管理、向量、空间扩展、媒体任务与统一切换）尚未全部接入 `src/index.js`、`src/server.js` 或控制台默认流程，`018-evolution.js` 也未注册到主迁移链；独立测试通过不等于这些功能已在线启用。详见[实施手册](docs/CLOTHO-DEVELOPMENT-V1-IMPLEMENTATION-PLAN.md) §8 与[开发历史](docs/DEVELOPMENT-HISTORY.md)。

Qzone 网页协议、编解码器范围、官方通道限制及模型输出质量仍有边界。代码中的去重与未知状态处理不是对任何网络、进程崩溃或第三方平台的“绝不重复”保证。使用者应遵守账号与服务条款，不将机器人用于骚扰或规避风控。

## 许可与文档

主许可 [AGPL-3.0-only](LICENSE)，保留 [原MIT声明](LICENSE-MIT)；仅 `personas/**/*.json` 适用 [人格数据MIT](personas/LICENSE)。这不是整个项目可任选 MIT 或 AGPL；第三方依赖和素材保留自身权利。新增贡献署名为 kerzeftu，范围见 [LICENSE-EXCEPTIONS](LICENSE-EXCEPTIONS) 与 [许可说明](docs/LICENSING.md)。

- [维护指南](docs/MAINTENANCE.md)：启动、升级、版本化配置、备份和恢复
- [控制台重设计说明](docs/CONSOLE-REDESIGN.md)：七工作区本地应用式控制台功能盘点、设计取舍、缺陷修复与验证记录
- [控制台设计与验收（历史）](docs/CONSOLE-UI-DESIGN.md)：早期 2026-11 四任务根 + A 方向覆盖层设计、字体与历史验收记录
- [架构](docs/ARCHITECTURE.md)：权威归属、数据与调用边界
- [排障](docs/TROUBLESHOOTING.md)：连接、权限、费用、调试和恢复
- [开发历史](docs/DEVELOPMENT-HISTORY.md)：阶段、发布后维护与 Clotho v1.0 验证语境
- [Clotho Development v1.0 实施手册](docs/CLOTHO-DEVELOPMENT-V1-IMPLEMENTATION-PLAN.md)：00–12 模块说明、测试与接线边界
- [协作约定](docs/WORKING-AGREEMENTS.md) · [开发者入口](AGENTS.md)
- [源码发布](docs/PUBLISHING.md)：安全暂存、保留历史与普通推送

首次部署、升级或恢复前，先阅读维护指南；不要沿用旧本机聊天、JSON主写、无限AI重选或启动补发的操作说明。
