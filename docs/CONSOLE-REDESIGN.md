# bot-clotho 本地控制台重设计说明

> 本文档对应 GitHub Issue #1（验收标准 6：功能与使用频率盘点、主要设计取舍与验证记录），作为 `bot-clotho` 本地应用式控制台（7 工作区架构）的当前设计与维护说明。此前 2026-11 的「四任务根 + A 方向覆盖层」历史记录保留于 [控制台设计与验收（历史）](CONSOLE-UI-DESIGN.md) 与 [控制台任务架构重构（第二版提案）](CONSOLE-TASK-ARCHITECTURE.md)。
>
> **命名与定位边界**：框架名是 `bot-clotho`，默认人格是**汐**（`personas/fallback/xi.json`），**Alice** 可经 `persona.package="fallback/alice.json"` 显式选回；二者都不是框架名。本控制台仅监听 `127.0.0.1`，是单进程 Node.js 提供的本地管理工作台，**不是** QQ 聊天客户端，也不引入前端构建链或外部 CDN。

---

## 1. 重设计背景与目标

### 1.1 原有架构的核心痛点

重设计前，控制台采用「4 个抽象任务根（`#/run` / `#/objects` / `#/robot` / `#/maintenance`）+ 16 个子路由」叠加在「9 个隐藏旧视图容器（`#view-overview`、`#view-identities`、`#view-groups`、`#view-extensions`、`#view-memories`、`#view-ledger`、`#view-persona`、`#view-settings`、`#view-diagnostics`）」之上的过渡壳层，存在四个结构性问题：

1. **仍像 URL 驱动的网页，而非本地应用工作台**：`#/robot`、`#/maintenance` 等中间目录页只做链接分发，常用操作需多跳一层；列表进入详情采用整页切换，丢失左侧目录与上下文。
2. **使用频率混排、对象归属错位**：高频的运行状态、Bridge 连接与活动时间线全挤在抽象的「运行」根下；「机器人」根把日常运营工具（表情库上传/标签、QQ 空间登录与发说说）、对象级工具（对象画像 `#profilePanel`）和低频系统参数（轮询间隔、定时空间）混在同一组用途页中；演示模式（`#demoMode`）也与首次 AI 配置分离。
3. **运行时 DOM 拆装与多层 CSS 叠加脆弱**：启动时通过 `composeTaskPages()` 从 9 个隐藏旧 `<section>` 中拆移节点并删掉旧容器，留下大量跨页状态泄漏（`#personaLegacyHost`、`#settingsAdvanced`）和孤儿 DOM 绑定（如 `#refreshStatusButton`）。同时 `public/styles.css` 累积超过 6,500 行（约 3,200 行旧基础样式 + 多层覆盖 + A 方向覆盖层），产生严重层叠冲突——最典型的是窄屏抽屉 `.sidebar`（`z-index: 30`）被 `.drawer-scrim`（`z-index: 50`）压在下面导致无法点击。
4. **缺少工作台级引导与全局态势反馈**：首次打开无 `#token=...` 链接时缺少页内口令粘贴登录；缺少依据服务端真实状态的首次配置清单；跨标签编辑配置时缺少底部常驻草稿操作条；临时调试锁定或配置待重启时缺少跨页全局横幅；没有键盘快速跳转与设置检索面板（`Ctrl+K`）。

### 1.2 重设计目标

- **按使用频率分层重组为 7 个一等工作区（3 组侧栏导航）**：高频「日常工作」、中频「配置与内容」、低频「低频维护」，进入即见核心工作面，消除空洞目录页。
- **彻底移除 9 个隐藏旧视图容器与 `composeTaskPages()` 运行时拆装**：所有工作区与控件在 `public/index.html` 中按真实语义位置一次性声明；仅保留单一共享内存草稿表单 `#configForm` 在编辑宿主间复用，避免多份表单状态分裂。
- **重建干净的单层原生 CSS 视觉体系**：以单层精简的 `public/styles.css`（约 2,600 行）取代多层历史叠加，严格遵守既有 CSP（`style-src 'self'`、`script-src 'self'`、零内联 `style=` 属性），无构建链、无外部字体/CDN。
- **100% 保留既有功能与旧路由兼容，并同步修复 12 项既有前端缺陷**。
- **零后端改动（`src/` 完全未触碰）**：不改动 `127.0.0.1` 回环监听、Bearer + Host/Origin 校验、ReadGate 授权优先于分页与正文、配置保存队列 CAS（`expectedVersion`）、`POST /api/pause`、debug 内存覆盖锁、以及备份/恢复门禁等所有服务端安全语义。

---

## 2. 完整功能与使用频率盘点表

下表盘点当前控制台 **100% 既有功能** 与新增工作台壳层能力，按使用频率分为四档，逐项核对原入口、新工作区路径及保护机制。

### 2.1 高频日常（侧栏分组：日常工作）

| 功能模块 | 频率分级 | 原路径/入口 | 新工作区与入口路径 | 核心操作与关键保护机制（CAS / 确认 / 只读等） |
| --- | --- | --- | --- | --- |
| 运行概览与通道状态 | 高频日常 | `#/run`（旧 `#view-overview`） | **总览** `#/home` | 读取 `/api/status` 与 `/api/runtime`；展示服务/AI/QQ/OneBot/空间/暂停/模式状态、作息/预算/动作槽/调试/自动备份摘要、当前需关注事项、能力与不可用原因及原始字段折叠区；纯只读，未知保持未知，不自动触发修复或外发 |
| Bridge / OneBot 实例状态与启停切换 | 高频日常 | `#/run/connections`、`#/run/connections/:id` | **连接 · 实例与运行** `#/connections`、`#/connections/:id` | Master-Detail 布局；左侧实例列表与模块能力声明（声明 ≠ 实机已验证），右侧详情展示传输连接、账号核验（`get_login_info`）、当前 owner、ready、fencing、能力证据与操作日志；启动/停止/切换（`POST /api/bridges/instances/:id/{start,stop,switch}`）均需显式确认；**`switch` 严格使用已保存配置中的 `expectedAccountId`**，不读取未保存草稿；保存 ≠ 启用 ≠ 启动 ≠ 就绪 |
| 连接配置与实例编排 | 高频日常（初配高频 / 日常中低频） | `#/run/connections/config` | **连接 · 连接配置** `#/connections/config` | 编辑 QQ 官方（App ID / Secret / 启用 / 沙箱）、OneBot Legacy（WS 地址 / Token / 启用）、Bridge 模式（`legacy` / `managed`）、空间实例 ID 及添加/编辑实例；新实例默认关闭；密钥留空保留服务端原值、不回显；与「配置」共享同一份内存草稿，走统一核对与 CAS 保存，不自动启动进程 |
| 活动时间线查询、分页与导出 | 高频日常 | `#/run/activity`（旧 `#view-ledger`） | **活动** `#/activity` | 按 `routeId`、`userId`、起止时间、每页条数筛选；区分筛选草稿与已应用条件；后端经 ReadGate 授权后才分页与返回正文，撤回正文仅见允许墓碑；基于真实 `nextCursor` 翻页（不猜总页数/随机跳页），翻页失败保留当前页并可原条件重试；导出（`GET /api/ledger/export`）严格绑定当前显示页已应用条件；支持从对象带范围进入与一键返回 |
| 单条活动记录详情 | 高频日常 | `#/run/activity/:recordId` | **活动 · 记录详情** `#/activity/:id` | 每次打开重新请求 `GET /api/console/activity/:recordId` 并走服务端复查授权与恢复门，不以列表缓存替代详情鉴权；返回原列表不丢筛选、页位、滚动位置与焦点 |
| 人物 / 群对象目录与只读摘要 | 高频日常 | `#/objects`（旧 `#view-identities`、`#view-groups`） | **对象与记忆** `#/objects` | Master-Detail 左侧固定对象目录；按类型（人物/群）与关键词查询（`GET /api/console/objects`），游标分页与失败原条件重试；底部折叠区保留只读「身份与关系」「群空间与权限」摘要 |
| 对象会话范围选择 | 高频日常 | `#/objects/:kind/:id` | **对象与记忆 · 对象与会话** `#/objects/:kind/:id`（兼容 `#/objects/:id`） | 右侧加载该对象关联的平台账号与会话上下文分页（`GET /api/console/objects/:id/contexts`）；必须显式选定明确会话范围后才开放跳往该会话活动、管理记忆或填入对象画像；无可靠 `scopeKey` 不开放可写记忆；绝不跨账号自动合并受众 |
| 会话长期记忆管理 | 高频日常 | `#/objects/memory`（旧 `#view-memories`） | **对象与记忆 · 会话记忆** `#/objects/memory` | 严格绑定已选 `scopeKey`（不默认回落到首项）；支持切换范围、刷新、新增长期记忆（内容/类型/重要度 1–10）、单条遗忘与清空当前范围；清空操作需显式确认；不伪造后端不存在的通用「编辑记忆」接口 |
| 对象画像读取与修订 | 高频日常（查阅）/ 中频（修订） | 原附属于 `#/robot/persona` 内 `#profilePanel` | **对象与记忆 · 对象画像** `#/objects/profile` | 按主体键（`user:*` / `group:*`）读取可见画像，支持从当前已选对象一键填入主体键；折叠写入区支持 `ingest` / `correct` / `forget`；**`correct` / `forget` 强制手动输入 `fieldId` 与正整数 `expectedRev`**（绝不自动补全）；`forget` 与撤回类意图提交前二次确认，失败保留表单输入 |

### 2.2 中频配置与内容（侧栏分组：配置与内容）

| 功能模块 | 频率分级 | 原路径/入口 | 新工作区与入口路径 | 核心操作与关键保护机制（CAS / 确认 / 只读等） |
| --- | --- | --- | --- | --- |
| 基础与模型配置（含演示模式） | 中频配置 | `#/robot/model`（`demoMode` 原在全量设置「显示与运行」组） | **配置 · 基础与模型** `#/config/model` | 本地演示模式开关（`#demoMode`）、AI Base URL / API Key / 模型（默认 `deepseek-flash`）/ 思考强度 / Temperature / 历史条数 / System Prompt、DeepSeek 联网搜索（总开关/Search/Fetch/独立 Key/上限）、每轮工具上限；统一内存草稿 + CAS 保存，密钥不回显 |
| 人格与人格工作室草稿 | 中频配置（常规）/ 低频高级（工作室草稿） | `#/robot/persona`（旧 `#view-persona`） | **配置 · 人格与草稿** `#/config/persona` | 展示当前生效人格（`GET /api/console/persona`，含包回退与警告）、编辑人格名称；提供指向 `#/objects/profile` 的跨区链；折叠旧只读人格来源摘要（`#personaLegacyHost`）；折叠「人格工作室草稿」（`#personaDraftPanel`）：草稿列表/创建/详情与素材/单条字段编辑（`accept`/`reject`/`unknown`/`edit`）/批准/发布——**`expectedRev` 与 `expectedVersion` 全程手动填写**，批准 ≠ 发布，409 冲突刷新不覆盖 |
| 互动策略、名单与行为预设 | 中频配置 | `#/robot/interaction`（预设原在 `#/robot/review` 附属区） | **配置 · 互动与安全** `#/config/interaction` | 行为预设（安静 / 平衡 / 活跃：先预览字段差异，再显式「应用到草稿」，仍需走统一保存与版本校验）；行为策略与允许名单（自动行动、暂停、允许用户/群、允许执行动作用户、冷却、每小时上限）、长期记忆策略、表情库策略、输入前延迟（需重启）、打字延迟、主动离开聊天、主动回访 |
| 空间策略与扩展能力开关 | 中频配置（基础）/ 低频高级（轮询与定时参数） | `#/robot/space`（旧 `#view-extensions`） | **配置 · 空间与扩展** `#/config/space` | 展示 4 项已接入扩展能力开关（即时保存单开关，要求当前无未保存草稿、无调试锁，开关闭合 ≠ 扩展运行时已启动）；提供前往 `#/tools/stickers` 与 `#/tools/qzone` 的快捷链；QQ 空间基础开关（启用/允许发布/历史 Headless 字段）；折叠高级区 `#settingsAdvanced` 收纳空间评论轮询（含 `dryRun`）与定时空间 `autonomy` 参数 |
| 配置核对、409 冲突解决与字段元数据 | 中频配置 | `#/robot/review`（旧 `#view-settings`） | **配置 · 核对并保存** `#/config/review` | 汇总跨分组与连接配置的全部内存草稿差异（秘密仅显修改意图，不回显原文）；通过 `PATCH /api/settings` 携带 `expectedVersion` 执行队列 CAS 保存；收到 `409` 后保留草稿基线并拉取服务端新版，逐字段人工选择「保留我的 / 采用新版」（秘密须显式决定写入或不改）；支持全量 4 组查看与放弃草稿确认；折叠展示服务端字段元数据参考（`#settingsMetaSection`） |
| 配置实时搜索 | 中频配置 | 原在设置区顶部 `#settingsSearch` | **配置** 顶部常驻搜索框 `#settingsSearch` | 支持按中文用途或技术键（如 `温度`、`ai.model`、`白名单`）检索字段并跨分组直达聚焦（命中高级区时自动展开 `#settingsAdvanced`） |
| 表情库浏览、上传与标签维护 | 中频内容（偏日常高频） | 原混在 `#/robot/space` 底部（旧 `#view-extensions`） | **空间与表情 · 表情库** `#/tools/stickers` | 进入自动加载 `/api/stickers`；按总结/标签搜索、分类筛选（全部/可爱/有趣）；启用表情库与自动收藏即时开关（直接写入配置，遇 409 刷新）；上传弹窗（图片/总结/必填标签/分类，不经 AI 审核）；预览弹窗通过 `fetch` + Bearer 生成 `blob:` URL（遵守 CSP `img-src`），支持编辑标签与删除确认 |
| QQ 空间登录、发布说说与评论检查 | 中频内容（偏日常高频） | 原混在 `#/robot/space` 底部（旧 `#view-groups`） | **空间与表情 · QQ 空间** `#/tools/qzone` | 仅适用于已就绪 NapCat 路线；登录探测、发布说说（正文/HTTPS 图片 URL/可见范围 好友4·公开1·自己64/允许空间发布即时开关）、评论轮询状态与立即检查；发布回执仅在服务端返回非空 `tid` 时确认成功，未知结果或重复请求绝不自动重发；Cookie 仅在服务端内存使用 |

### 2.3 低频排障与高风险操作（侧栏分组：低频维护）

| 功能模块 | 频率分级 | 原路径/入口 | 新工作区与入口路径 | 核心操作与关键保护机制（CAS / 确认 / 只读等） |
| --- | --- | --- | --- | --- |
| 排查与诊断、重连适配器、候选任务门禁 | 低频维护 | `#/maintenance/diagnostics`（旧 `#view-diagnostics`；候选任务原在 `#/maintenance` 目录页） | **维护 · 排查与诊断** `#/maintenance/diagnostics` | 刷新诊断状态、手动重连适配器（`POST /api/reconnect`）、服务与通道快照、定时发空间状态（`status.autonomy`）、候选任务门禁只读列表（仅展示生产者/能力/门禁判断，无执行/发送/取消入口） |
| 临时调试覆盖会话 | 低频高风险 | `#/maintenance/debug`（旧 `#view-settings` 内 `#debugPanel`） | **维护 · 临时调试** `#/maintenance/debug` | 内存 overlay，重启自动关闭、不污染正常学习；**必须勾选 `#debugConfirmed` 风险确认才启用「开始调试」**；会话期间普通持久配置只读（但全局暂停走 `POST /api/pause` 仍可用）；更新覆盖携带 `session.version`，遇 409 刷新状态且不覆盖输入框；停止调试需二次确认，不撤销已发生费用或在途发送；展示正常值/临时值/有效值对照表 |
| 三线备份创建与恢复前只读验证 | 低频高风险 | `#/maintenance/backup`（旧 `#view-diagnostics` 内备份区） | **维护 · 备份与验证** `#/maintenance/backup` | 刷新备份、立即备份（202 受理后轮询至完成）、展示三条独立保留线（30 分钟/5、每日/7、自然月/12）、最近任务、快照列表与异地状态；恢复前只读验证要求 **先选目录 → 再显式点击「上传载荷」（≤64 MiB）获取进程内 `resourceId` → 点击「验证资源」**，结论严格以服务端内层 `result.valid` 为准，绝不自动恢复或切换正式数据根 |

### 2.4 全局壳层与引导能力（跨工作区常驻）

| 功能模块 | 频率分级 | 原路径/入口 | 新工作区与入口路径 | 核心操作与关键保护机制（CAS / 确认 / 只读等） |
| --- | --- | --- | --- | --- |
| 首次配置引导清单 | 首次高频 / 完成后自动收起 | 无（新增） | **总览**顶部 `#onboardingCard` | 仅基于已读取的服务端真实状态计算配置进度与下一步跳转链接；配置完成后自动收起，支持手动折叠/展开；只跳转引导，不自动写入配置或触发外发 |
| 手动粘贴口令登录 | 登录态失效时 | 原 `#authNotice` 仅纯提示，无表单（新增 `#tokenLoginForm`） | 全局顶栏下方 `#authNotice` / `#tokenLoginForm` | 令牌缺失、过期或无效时显示；允许粘贴启动终端打印的 token 并以密码框提交；写入当前标签页 `sessionStorage` 主键 `clotho.console.token`（兼容迁移旧键 `xiaoyu.console.token`），绝不写入 URL 或 `localStorage` |
| 全局未保存草稿常驻底栏 | 跨页编辑期常驻 | 原仅在用途页上下文行提示（新增 `#draftActionBar` + `#topbarDraftButton` + `#navConfigBadge`） | 全局底部 `#draftActionBar` & 顶栏 `#topbarDraftButton` | 当存在跨页未保存配置草稿时全局常驻，显示未保存状态并提供「放弃草稿」（二次确认）与「核对并保存」（跳转 `#/config/review`） |
| 全局调试 / 重启状态横幅 | 异常或特殊态常驻 | 原分散在各页内部（新增 `#globalDebugBanner` / `#globalRestartBanner`） | 全局顶栏下方 `.global-banners` | 临时调试会话活跃时全站警示并提供「查看调试」「停止调试」（仍保留二次确认）；传输或模式变更待生效时提示并提供「立即重连」；模式切换明确说明需手动重启服务 |
| 侧栏本机状态摘要与全局暂停开关 | 全局常驻 | 原侧栏底部 `#pauseToggle` / 窄屏 `#mobilePauseButton` | 侧栏底部 `#sidebarStatusList` + `#pauseToggle` / 顶栏 `#mobilePauseButton` | 实时汇总服务/AI/QQ/OneBot/空间状态与回环监听提示（`127.0.0.1`）；全局暂停改走 **`POST /api/pause`（带 `expectedVersion` CAS）**，确保临时调试锁定普通配置时仍可一键紧急暂停 |
| 快捷键命令面板 | 全局高频快捷 | 无（新增） | 任意页面 `Ctrl+K` / `⌘K` 或侧栏 `#commandPaletteTrigger`（`#commandPaletteDialog`） | 索引全部 17 条核心工作区/功能命令（见 `public/task-routes.js` `CONSOLE_COMMANDS`），支持中英文关键词过滤、`↑`/`↓`/`Enter`/`Esc` 键盘导航，跳转后自动聚焦目标字段（如对象画像 `#profileSubjectKey`） |

### 2.5 既有功能可达性对账与旧路由兼容

经逐项核对 `public/index.html` 与 `public/task-routes.js`，重设计前四根 16 页及更早九域控制台中的**全部既有功能均已保留且可达**，没有静默删除任何仍在使用的管理能力（生产本机聊天 `/api/chat`、旧 `POST /api/config`、旧导入导出此前已按阶段 8 退役，本轮未恢复）。

旧书签、历史文档或代码内链接通过 `public/task-routes.js` 的单一路由解析器无缝重定向并规范化到新路径：

| 兼容来源 | 旧路径 / 标识符 | 重定向后的规范路径 |
| --- | --- | --- |
| 旧四根路由（运行） | `#/run`、`#/run/connections`、`#/run/connections/config`、`#/run/connections/:id`、`#/run/activity`、`#/run/activity/:id` | `#/home`、`#/connections`、`#/connections/config`、`#/connections/:id`、`#/activity`、`#/activity/:id` |
| 旧四根路由（机器人） | `#/robot`、`#/robot/model`、`#/robot/persona`、`#/robot/interaction`、`#/robot/space`、`#/robot/review` | `#/config/model`、`#/config/model`、`#/config/persona`、`#/config/interaction`、`#/config/space`、`#/config/review` |
| 旧四根路由（对象与维护） | `#/objects`、`#/objects/:kind/:id`、`#/objects/memory`、`#/maintenance`、`#/maintenance/{diagnostics,debug,backup}` | 保持原路径规范（`#/maintenance` 直达 `#/maintenance/diagnostics`，并新增 `#/objects/profile`） |
| 旧九域视图 ID（`LEGACY_VIEW_PATHS`） | `run` / `overview`、`settings` / `robot`、`diagnostics`、`ledger`、`identities` / `groups`、`memories`、`persona`、`extensions` | `#/home`、`#/config/model`、`#/maintenance/diagnostics`、`#/activity`、`#/objects`、`#/objects/memory`、`#/config/persona`、`#/config/space` |
| 跨区节定位（`SECTION_ROUTES`） | `#settingsGroupConnection` / `#bridgeInstancesFieldset`、`#bridgePanel`、`#backupSection` / `#backupVerifyGroup`、`#configForm` / `#settingsMetaSection`、`#settingsAdvanced`、`#debugPanel` | `#/connections/config`、`#/connections`、`#/maintenance/backup`、`#/config/review`、`#/config/space`、`#/maintenance/debug` |

---

## 3. 主要设计取舍（Design Trade-offs）

### 3.1 为什么选择「7 个按频率分层的工作区（3 组导航）」而非「4 个抽象根 / 16 页 + 9 个隐藏旧视图 + `composeTaskPages()`」

- **收益**：
  - 消除 `#/robot`、`#/maintenance` 等只做跳转的中间目录页，用户点击左侧一级导航即可直接进入目标工作面（如默认直达 `#/config/model`、`#/maintenance/diagnostics`、`#/tools/stickers`）。
  - 通过侧栏三组显式分层（**日常工作** / **配置与内容** / **低频维护**），把高频监控查询、中频配置与内容操作、低频高风险排障与备份在视觉和认知上清晰隔开，不再把所有高频入口藏在「运行」一个折叠词里。
  - 删除 9 个隐藏 `<section id="view-*">` 和 150+ 行 `composeTaskPages()` 运行时 DOM 搬移逻辑，HTML 结构即最终呈现结构，彻底根治节点跨页泄漏与孤儿事件绑定。
- **取舍与保留**：
  - 唯一有意保留的 DOM 复用是全局共享的 `#configForm`（在 `#connectionConfigFormHost`、`#purposeConfigFormHost`、`#reviewFormHost` 之间按当前编辑页挂载并过滤 `fieldset[data-purpose]`）。原因很明确：确保跨标签编辑始终只有**一份内存草稿权威与一个 `expectedVersion`**，绝不因拆页而复制表单字段或产生草稿漂移。
  - 侧栏从 4 项增至 7 项，在桌面端 248px 侧栏内配合 3 个组标题依然一屏完整可见，远低于导航过载阈值；代价是在 `≤900px` 窄屏通过抽屉收纳，换取主区无冗余顶层目录。

### 3.2 为什么在「连接」与「对象与记忆」采用主从（Master-Detail）布局

- **桌面端（`>900px`）**：实例管理与对象排查都属于「在列表里逐个切换、对照细节、连续操作」的高频模式。左侧 `.master-pane` 常驻实例列表或人物/群目录（保留筛选条件、游标页位和滚动位置），右侧 `.detail-pane` 原地切换详情、执行启停/切换，或在对象工作区内无缝切换「对象与会话 / 会话记忆 / 对象画像」三个子栏，避免反复来回跳转。
- **窄屏端（`≤900px`）**：单列显示列表；选中具体实例或对象进入详情时，通过 `.master-detail.is-detail-open` 折叠左侧列表并显示显式返回按钮（`#connectionDetailBackButton`、`#objectDetailBackButton`），保证窄屏阅读宽度与可读性，同时在 `≤520px` 下确保主按钮与导航项具备 `min-height: 44px` 触控目标。

### 3.3 为什么迁移对象画像与演示模式，并把「空间与表情」与「配置」分离

- **对象画像（`#profilePanel`）从「人格」迁至「对象与记忆」（`#/objects/profile`）**：对象画像针对 `user:*` / `group:*` 主体记录和修订用户/群认知，操作对象是「具体的人或群」而非机器人的自身人格包。迁入对象工作区后，用户在左侧选中人物/群与会话即可点击 `#openContextProfileButton` / `#profileFillSubjectButton` 一键带入主体键；同时在 `#/config/persona` 保留明确跨区引导链接，兼顾旧习惯用户。
- **演示模式（`#demoMode`）归入「配置 · 基础与模型」（`#/config/model`）**：首次启动默认处于演示模式，维护者在填完 AI Base URL / API Key / 模型后紧接着决定是否关闭演示模式进入真实运行。将其与 AI 配置同屏呈现，与首次配置引导清单的自然顺序一致，不再藏在「显示与运行」长表角落。
- **「空间与表情」（`#/tools/stickers`、`#/tools/qzone`）独立于「配置 · 空间与扩展」（`#/config/space`）**：上传/删改表情标签、登录 QQ 空间、发布说说、立即检查评论都属于**即时生效的日常内容操作**，而空间评论轮询间隔、静默时段、扩展开关属于**中低频系统配置**。将两者拆开后，避免了在同一页里混放「改完立即落盘的按钮」和「需要统一核对保存的草稿表单」，降低误操作概率；两处彼此保留快捷互跳链。

### 3.4 为什么引入常驻草稿底栏、全局调试/重启横幅与 `Ctrl+K` 命令面板，同时严守既有安全护栏

- **引入工作台级全局反馈**：
  - 跨分组编辑设置时，底部常驻 `#draftActionBar`（配合顶栏 `#topbarDraftButton` 与侧栏 `#navConfigBadge`）让未保存变更在任意页面清晰可见，避免切去查活动或看连接后遗忘草稿。
  - 临时调试进行中（`#globalDebugBanner`）或连接/模式待重启重连（`#globalRestartBanner`）直接置顶跨页提醒，避免维护者在其他页面疑惑「为什么配置按钮变灰」或误以为模式变更已生效。
  - `Ctrl+K` / `⌘K` 命令面板（17 条结构化命令 + 中英关键词）面向熟悉功能的本地维护者提供零鼠标跳转体验。
- **绝不为便利牺牲安全边界**：
  - 对象画像 `correct` / `forget` 的 `expectedRev`、人格工作室草稿编辑/批准的 `expectedRev` 与发布的 `expectedVersion` **全部维持人工对照列表手动填写**，绝不自动填充。
  - 持久配置保存继续走统一核对 + `PATCH /api/settings` CAS，`409` 冲突绝不静默重试或覆盖未编辑字段，秘密字段绝不回显或入 URL/`localStorage`。
  - 命令面板只做页面路由跳转与焦点定位，不直接触发任何写操作或外发动作。

### 3.5 为什么以单层原生系统字体 CSS 体系取代多层历史叠加主题

- **淘汰多层叠加样式（原逾 6,500 行）与 SimSun 回退问题**：历史 [控制台设计与验收](CONSOLE-UI-DESIGN.md) 的 CDP 实测已证明，在未随包分发字体文件的前提下，原思源宋体栈在 Windows 实机上实际回退到了 **SimSun（宋体）**，在密集表格、表单与状态面板中可读性反而弱于系统 UI 字体；且旧基础样式与 A 方向覆盖层两层叠加导致维护成本高、层叠冲突频发。
- **新单层体系（`public/styles.css`，约 2,600 行）**：
  - **字体栈**：正文与控件采用本机原生无衬线 UI 字体栈（`PingFang SC` / `Hiragino Sans GB` / `Microsoft YaHei UI` / `Segoe UI` / `system-ui`），代码/ID/路由/日志采用等宽字体栈（`ui-monospace` / `Cascadia Mono` / `SFMono-Regular` / `Consolas`）——零 CDN 请求、零随包字体体积与许可负担。
  - **色彩与层级**：保留广受认可的暖中性浅/深色表面（浅色 `--bg: #f6f5f0` / `--side: #eeece6` / `--surface: #ffffff`；深色 `--bg: #171715` / `--side: #121210` / `--surface: #20201d`，跟随 `prefers-color-scheme`），引入克制的板岩靛蓝主交互色（`--accent: #2b4c72` 浅 / `#8cb4e2` 深）与明确的文字+色标语义状态色（`--success`、`--warning`、`--danger`），避免无强调色体系下主按钮与次按钮难以一眼分辨的问题。
  - **严格 CSP 与无障碍**：`public/index.html` 零内联 `style=` 属性，完全兼容 `src/server.js` 的 `style-src 'self'` 与 `script-src 'self'`；显式声明可预测的 `z-index` 层级（`.drawer-scrim: 40` < 窄屏 `.sidebar: 50` < `.toast-region: 60` < `.skip-link: 100`）；保留 `:focus-visible` 焦点环、`skip-link` 与 `prefers-reduced-motion` 适配。

### 3.6 为什么严格坚持「零后端改动（`src/` 不动）」

- 既有后端（`src/server.js`、`src/console/`、`src/config.js`、`src/security/`、`src/storage/` 等）已经通过多轮定向隔离测试并承载核心安全约束（`127.0.0.1` 回环、Bearer + Host/Origin 校验、ReadGate 先鉴权后分页与正文、队列 CAS、debug 锁、`POST /api/pause`、恢复治理门禁）。
- 本次重设计完全建立在既有 API 契约之上（含已有的 `POST /api/pause`、4 个 `/api/console/*` 只读端点与 Bridge/Profile/PersonaDraft/Backup 路由），做到**零后端改动**，从而保证全部服务端安全不变量原封不动、风险面完全收口于纯静态前端 `public/`。

---

## 4. 本次同步修复的既有前端缺陷清单

重设计过程中逐项审计了既有 `public/` 实现，同步修复以下 12 项具体缺陷，并清理了历史遗留的重复/失效 DOM 绑定：

| # | 缺陷现象 | 原实现根因 | 重设计修复方式 |
| --- | --- | --- | --- |
| 1 | **窄屏导航抽屉被遮罩层压住，无法点击** | 旧 `public/styles.css` 基础层定义 `.drawer-scrim { z-index: 50 }`，后置 A 覆盖层在 `≤900px` 将 `.sidebar` 设为 `z-index: 30`，导致抽屉位于遮罩之下 | 重建单层 `public/styles.css`，明确分层：`.drawer-scrim` 为 `z-index: 40`，窄屏 `.sidebar` 为 `z-index: 50` |
| 2 | **`#personaLegacyHost` 跨配置标签页泄漏** | `composeTaskPages()` 动态创建 `#personaLegacyHost` 并插在 `#personaEffectiveHost` 后，而 `renderPurposePage()` 切离 `persona` 时未对其设置 `hidden` | 废弃动态插入，在 `public/index.html` 中将 `#personaLegacyHost` 静态纳入 `#purposePersonaHost` 内，由父容器随当前配置分组统一显隐 |
| 3 | **表情库进入页面不会自动加载** | `loadStickers()` 仅绑定在 `#refreshStickersButton` 点击与写操作回调上，路由进入时从未自动拉取，页面长期停在「已收藏 0 张」 | 表情库迁至独立工作区 `#/tools/stickers`，路由进入且已认证时自动调用 `loadStickers()` |
| 4 | **`#applyPresetButton` 永远处于禁用状态** | HTML 声明 `disabled`，但 `previewPreset()` 与 `renderPresetPreview()` 在用户选中预设后从未将按钮 `disabled` 置回 `false` | 根据是否存在已选预设草稿及调试只读锁状态，动态同步 `#applyPresetButton.disabled` |
| 5 | **Bridge `switch` 操作误读未保存草稿的 `expectedAccountId`** | `renderConnectionDetail()` 校验按钮状态用的是已保存配置 `savedExpectedAccountId()`，而 `runBridgeAction(..., "switch")` 却调用 `expectedAccountIdForInstance()` 读取表单未保存草稿 `collectBridgeInstanceDrafts()` | 统一改为使用已保存配置基线中的 `expectedAccountId`，确保运行操作绝不消费未保存草稿 |
| 6 | **`renderConnectionDetail` 能力项显示 `[object Object]` 且 owner 显示原始 `"true"`** | `bridgeStatusView()` 返回的 `row.capabilityLines` 每项是对象（含 `.line` / `.evidenceText`）却被直接拼为 `` `${line}` ``；`row.owner` 为布尔值却直接拼为 `row.owner \|\| "未知"` | 正确读取能力对象的 `line` 与 `evidenceText` 字段，并将布尔值 `row.owner` 映射为明确中文状态文案 |
| 7 | **`renderOverviewProblems` 错读 `bridge.instances` 导致总览常误报未读取** | `renderOverviewProblems()` 检查顶层 `Array.isArray(bridge.instances)`，而 `GET /api/bridges` 实际嵌套在 `bridge.status.instances`（需经 `bridgeStatusView()` 归一化） | 统一通过 `bridgeStatusView(state.bridgeStatus)` 读取实例运行与就绪汇总 |
| 8 | **`#settingsAdvanced` 跨配置标签页泄漏** | `placeConfigForm()` 只对 `form.querySelectorAll("fieldset")` 按 `data-purpose` 切换 `hidden`，未隐藏外层 `<details id="settingsAdvanced" data-purpose="space">`，导致空折叠框出现在其他配置分组中 | 同步控制 `#settingsAdvanced` 显隐，仅在 `space` 分组与全量 `config-review` 视图中展示 |
| 9 | **`#backupUploadFiles` 选中目录后即自动上传** | `bindEvents()` 为 `#backupUploadFiles` 的 `change` 事件直接绑定了 `uploadBackupResource()`，选完文件夹未点确认就直接 POST 上传 | 移除选文件即自动上传行为；`change` 仅更新已选目录摘要与大小提示，必须由用户显式点击 `#uploadBackupButton`（「上传载荷」）后才发起上传 |
| 10 | **`#reviewSummaryText` 始终停留在初始占位文案** | DOM 与 `taskElements.reviewSummaryText` 已存在，但 `renderReviewPanel()` 从未向其写入内容，始终显示「尚未读取配置。」 | 在 `renderReviewPanel()` 中按加载状态、待保存差异字段数与 409 冲突状态实时更新 `#reviewSummaryText` |
| 11 | **全局暂停按钮误走 `PATCH /api/settings`，临时调试期间无法暂停** | `changePause()` 调用 `patchSettings({ policy: { paused } })`，在 debug active/closing 期间因持久配置只读锁被拒；后端实已提供专用 `POST /api/pause`（`{ paused, expectedVersion }`） | 全局暂停开关（`#pauseToggle` / `#mobilePauseButton`）改调 `POST /api/pause` 并携带 `expectedVersion`，调试期间仍可紧急暂停且保留 CAS 冲突保护 |
| 12 | **`#startDebugButton` 在未勾选 `#debugConfirmed` 时仍被重新启用** | `renderDebugStatus()` 刷新状态时直接覆写 `startDebugButton.disabled = Boolean(status?.session) \|\| status?.available === false`，忽略 `!elements.debugConfirmed.checked` | 统一开始调试按钮的禁用计算逻辑，无论状态刷新与否都必须满足已勾选 `#debugConfirmed`、无进行中会话且接口可用 |
| 13（结构清理） | **重复/失效 DOM 绑定与 `composeTaskPages()` 运行时拆装残留** | 9 个隐藏旧视图在启动时被拆除并丢弃（例如 `#refreshStatusButton` 已被移除但仍挂着事件监听，另又存在 `#diagnosticsRefreshButton`） | 彻底移除 9 个隐藏旧视图容器与 `composeTaskPages()`，清理孤儿元素引用与重复绑定，所有工作区与按钮采用单一静态声明 |

---

## 5. 验证记录

> 本节严格区分**实际执行的命令与通过结果**、**本轮未执行的真实浏览器实测**与**明确未覆盖边界**，不将定向子集通过外推为全仓或线上就绪证明。

### 5.1 静态检查与自动化测试

以下检查均在 **Windows / Node.js `v24.20.0`** 环境的最终代码上执行，`src/` 本次零改动：

| 检查 / 测试命令 | 退出码 | 结果（pass / fail / skipped） | 耗时 | 覆盖范围摘要 |
| --- | --- | --- | --- | --- |
| `npm run check` | `0` | 通过 | — | Node.js `v24.20.0` 版本校验、`ws` 依赖存在性、项目结构与 JS 语法检查通过 |
| `node --test test/stage8-ui.test.js test/console-ui-migration.test.js test/bridge-p5.test.js test/console-redesign.test.js` | `0` | **37 tests / 37 pass / 0 fail / 0 skipped** | 约 `7.35s` | Windows 非 ASCII 路径修复、7 工作区静态结构与严格 CSP 零内联 / 零 `innerHTML` 核验、全部既有安全 / CAS / `409` / Token 迁移 / 恢复嵌套判据 / 调试锁 / 账本游标 / 对象显式上下文 / 画像与人格草稿只读与手动确认守卫，以及 13 项重设计新增用例（路由兼容、引导清单、手动登录、`POST /api/pause`、预设按钮、Bridge `switch`、备份选目录不自动上传、调试确认门槛、底部草稿条、命令面板等） |
| 控制台与服务端关联测试批次（`test/console-*.test.js`、`test/server.test.js`、`test/stage8-services/*.test.js`，共 13 个文件） | `0` | **94 tests / 94 pass / 0 fail / 0 skipped** | 约 `7.42s` | 控制台只读查询、鉴权与 ReadGate、配置版本队列、恢复治理、调试会话与 Bridge 相关既有服务端回归（`src/` 零改动） |

- **独立代码与安全审计复查（随后已全部修复并复测通过）**：
  - 补全 `/api/status` 的 `aiReady` / `ai.ready` 解析；
  - 补全 `/api/backups` 对象形态故障检测（`backupLineEntries`）；
  - 修复跨路由聚焦竞态与 `.skip-link` 防路由劫持；
  - 修正窄屏 Master-Detail 的 `.mobile-collapsible` / `.mobile-only-back` 交互规则；
  - 修复暗色模式 `.toast.toast-error` 的 WCAG 对比度（亮色 `6.57:1` / 暗色 `8.39:1`）；
  - 修复 `startDebug()` / `updateDebugSession()` 在 `finally` 阶段的按钮禁用状态；
  - 增加 `#/objects/memory` 空 scope 防卡死保护。

### 5.2 本地真实浏览器实测

- **实测状态**：**本轮按最小测试策略未执行真实浏览器端到端手工或自动化实测。**
- **已替代覆盖与待核验项**：核心交互流程、路由重定向、安全护栏、窄屏抽屉/主从切换规则与暗色对比度已通过 fake-DOM 自动化测试及静态 CSS/DOM/对比度/CSP 审计覆盖；真实浏览器下的桌面 `1440px` / 窄屏 `375px`、浅色与深色视觉呈现以及真实键鼠操作待合并前或本地启动后进一步核验。

### 5.3 明确未覆盖边界

以下范围**明确不在本轮验证覆盖内**，不得将隔离前端测试结果误报为全仓通过或线上就绪：

1. **真实平台与外部通道**：未连接真实 QQ 账号、NapCat、LuckyLilliaBot、Lagrange.OneBot 或官方 QQ 机器人；未验证真实 `get_login_info`、真实 Bridge 进程启停/切换、真实 QQ 空间 Cookie/发帖/评论。
2. **真实模型与生产数据**：未使用真实线上 AI Key、联网搜索 Key 或媒体生成供应商；未触碰生产 `data/` 目录或真实用户数据；未重启/部署正式运行的 `bot-clotho` 实例，未执行真实备份恢复或正式状态根切换。
3. **全仓历史测试（`npm test`）**：未运行耗时较长的全仓 `npm test` 全部历史测试（此前抽样中止时观察到 `test/core.test.js` 存在与本次前端改动无关的既有 Windows 环境问题：`main.sqlite-shm` `EBUSY` 及 `defaultConfig.memory.listen` 断言差异）。
4. **真实浏览器 GUI 与后端改动**：未执行真实浏览器 GUI 视觉与端到端交互实测，也未执行跨浏览器/读屏辅助技术实机审计或 Windows 实机双击脚本测试；`src/` 后端代码本次零改动，服务端安全、存储与协议行为保持原状。
