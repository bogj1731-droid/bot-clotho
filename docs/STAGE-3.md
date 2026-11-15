# 阶段3：统一候选、预算、关系作息、支持与调试

> 本文是阶段3当批记录，保留当时的实现、验证与限制；后续阶段已改变部分边界。当前框架名为 bot-clotho（内部默认人格仍为 Alice），现行使用与维护见 [README](../README.md) 与 [维护指南](MAINTENANCE.md)。文中提到的开发时内部日志/自测记录未随仓库提供；涉及许可与 push 的表述均为当时状态。

## 当前状态（2026-11-09）

阶段3代码接线、必要合成验证和明确边界修复已完成；各批原生closing已收到。最终文档与git收尾按用户确认执行，不追加代理、测试或权限。尚未启动真实服务、真实QQ或付费AI，也没有部署验证。基线为`4b1fb150f1e8c583b6433ee2ccecfd3d55cda043`（运行层`b0b12b6`、四路消费者`2a57c73`）；阶段2已完成的身份/来源/ACL/恢复及实际送达规则继续有效。最终组装把四路消费者与真实`ActionService`、预算包装、关系/作息/活动、debug、投递门连成一条实际生产路径；真实供应商/平台端到端、部署和账号态仍未验证。

## 修改前备份

- 完整归档：`backups/stage3-20261109-4b1fb15.tar.gz`，包含项目（仅排除递归backups），未覆盖已有文件。
- 大小2660406字节；SHA-256 `1dfc98606627873e656072bc5dc61cac35f2725f32b2f94b8a9562309ebc0d34`。
- `tar`与一次`gzip -t`退出均为0。归档可能包含运行秘密，不纳入git或公开分发。

## 第一批历史快照：独立底座完成，当时生产接线尚未完成

| 任务 | 计划交付 | 目前边界 |
| --- | --- | --- |
| T01 | 已实现预算预占/受理/结算、未知费用保留、AI usage返回；12项定向通过 | 006尚未注册，尚未接实际供应商调用者 |
| T02 | 已实现来源化关系、同人格共享日计划、会话/夜间/关心活动；9项定向通过 | 007尚未注册，尚未替换既有JSON决策与业务触发 |
| T03 | 已实现支持纯分路、内存debug会话与撤销token；10项定向通过 | 尚未接管理API及真实发送/学习取消 |

三个任务写入路径独立，使用原生`deepseek-official/deepseek-flash`和`reasoning_effort=max`；宿主未回显实际backend元数据，不额外声称已核验实际路由。新增迁移本批不注册，不因独立模块可调用便宣称阶段3已经生效。

## 第二批历史快照：共享运行层已接线（2026-11-09）

本批在独立底座上增加运行接口，不重写已可用的底座：

- 迁移`006-budget.js`、`007-rhythm-relationships.js`和新`008-actions.js`已在`src/storage/sqlite.js`的`MIGRATIONS`注册；单进程仍只走`SqliteStorage`写屏障和同步事务。启动恢复顺序为：交付计划`recover()`→预算`recover()`→动作候选`recover()`→`gate.setReady(true)`；旧`selected`终止为`cancelled`、旧`running`收敛为`unknown`，不重放。
- `src/hub/actions.js`：持久候选（`dedupe_key`唯一、固定优先级support100/direct80/continuation60/followup40/proactive20、TTL、来源引用、input/access/permission/debug版本），执行器只在内存。`offer/run/cancel/cancelForDebug/recover/status/close`；同route最多1个、全局默认2（`generation.maxConcurrent`，1–8）；abort或cancel后未settled仍占槽；pending/selected可取消，running只发abort并记`slotReleased:false`；不取消`sent/sending/unknown`投递。执行前及开始/发送/副作用/提交阶段复检来源、暂停/阻断、接管和debug token。
- `src/hub/budgeted-calls.js`：包装`ai.chat`和`WebSearchClient.search/fetch`。每次真实调用先生成独立`requestId`并预占；usage/价格/币种任一未知时保留`null`并结算为`uncertain`，不把未知当0。价格单位是微货币/百万token、微货币/张；配置在`budget.prices.chat`、`budget.prices.models[model]`、`budget.prices.webSearch`。普通输出默认1024（128–8192），调用方或模型配置更低时保留更低值。
- `src/hub/runtime-context.js`：用`AsyncLocalStorage`携带route、bucket、source、action/turn、debug token和版本；不保存提示词或token正文。无上下文的付费调用标为`unattributed`，但仍记账。
- Debug API（本机Console Bearer+Host/Origin不变）：`GET /api/debug/status`、`POST /api/debug/start`、`PATCH /api/debug/:id`、`POST /api/debug/:id/stop`。默认30分钟（1–120）、`ignoreCost=false`；debug活动时`POST /api/config`返回409 `DEBUG_CONFIG_LOCKED`，但`/api/pause`、名单/暂停/恢复等停止控制仍可用。撤销时同步失效旧token，再取消候选/pending投递/延时队列，不等在途回执。
- `src/index.js`注入：`BudgetService`（策略随route debug overlay）、包装后的`chat`/`webSearch`、`MemoryManager`和`UserUnderstanding`的chat、`Engine.chat/reviewChat`；`Engine.handle`经Proxy建立事件上下文；关闭时先关debug和actions。`/api/status`暴露只读debug状态。

定向测试共18项全部通过：迁移注册与恢复2、动作并发/去重/恢复4、预算预占/结算/未知/联网7、debug撤销/API2、运行上下文与动作子调用3。实际命令与日志为开发时内部证据，未随仓库提供。未跑全量`npm test`/`npm run check`，未做压力或额外模型review。

仍未接线：真实生产者尚未调用`offer/run`或稳定提交`registerExecutor`；回访、定时空间/评论、表情、退出判断、自主等旧路径仍直接使用自己的chat或调度，没有逐项接入预算上下文；关系/夜间支持尚未替换既有业务决策；Web界面没有debug控制表单；account/global debug scope只有实现和route级HTTP测试。以上留给下一任务，不在本批宣称完成。

## 第三批：独立消费者改造已完成（2026-11-09）

在`b0b12b6`上冻结共同DI契约，由四个非重叠任务并行消费：主会话/退出判断、后台记忆/摘要/画像、回访/自主/空间发布、表情分类/空间评论。每路只改自己的旧模块和专用测试，使用原生DeepSeek Flash max，不共享同Run新helper，也不改共同index/config/底座。四路原生closing均已返回：T01会话/退出94项、T02学习46项、T03主动63项、T04资源64项定向通过，共267项，其中新增44项。没有重复执行子代理自检或跑阶段末全量检查。主会话抽检真实Engine本地支持路径的零history/模型、实际sent引用与零正常学习；新增消费者DI整体边界核对未发现需重写的冻结契约bug，但不把假facade当生产已组装。

契约区分原捕获origin、实际已发送事实与正常学习：debug关闭不得把原任务刷新成normal，不能抹掉已发生费用/交付；新学习和未发副作用必须复查原来源/权限。各路以假注入验证自己的真实调用点；完整facade/统一选择排队、生产构造器注入及实际小集成，已在下一节由单写者完成。

## 后续共享链

第二批已建立统一actions/供应商预算/管理与恢复接口，并接Engine、记忆/画像和联网边界；最终组装已把回访、空间/评论、表情、退出判断、自主等旧生产者逐项接入同一facade、上下文与发送门。代码层已闭合，但真实QQ/付费AI/部署仍未验证，不能据此宣称现网所有付费尝试和外发都已实测受约束。

关键边界：未知费用不是零；取消可能已受理的请求不释放成零；支持预算属于共享总额；有效已付费回复发送不再取生成额度。关系不能授权限，debug不能越过身份/名单/来源/暂停/接管/恢复门；overlay只在内存，真实入账、发送和费用仍保留。

不提前实现阶段4–8的Engine重构、新群社交/表达/媒体或UI，不扩大原采集与主动权限。

## 检查与未验证

独立底座批次的历史记录：三个原生closing Result均已返回，定向共31项通过（12+9+10），未跑阶段末全量`npm test`/`npm run check`。主会话按小Run抽检预算10、两路各占7仅一次真实调用及最终日志；核对写入边界无越界，做一次独立底座整体契约边界review，未发现需改写的确证bug，未重复执行子代理自检。子代理保留其失败修复日志，不把早期失败隐去。

阶段末既有`npm test`/`npm run check`已各执行一次：601项中595通过、6失败，check退出0；6项失败均为旧001–005/schemaVersion 5迁移断言。一次新增接线边界核对后，Flash max定向修复了迁移断言、短周期轮询、主动作提前释放投递槽、受限危险支持不可达及关系拆分空hook。新增5项回归、含旧失败断言的63项受影响既有、24项相关定向均通过，语法检查退出0；没有再次跑全量，不能宣称修后全量绿。之前组装18项及105项子集记录保留，不把重叠子集相加。未另加模型review/实机/压力测试。未知费用与供应商账单可能不一致；本地支持词表有误报漏报；identity拆分只迁移可证明来源、本机local聊天不写hub活动等边界见下节“已知遗留”。真实账号态、真实供应商与部署仍未验证。

## 最终共享组装（FINAL-ASSEMBLY，2026-11-09）

在`2a57c73`上由单写者完成，未新增阶段4–8、依赖或真实部署。核心是新增`src/hub/stage3.js`的`Stage3Hub`，把原先各自用假facade验证的消费者接到同一条生产路径：

- `captureWork(options)`/`currentWork()`/`runWork(options, fn)`/`canLearn(origin)`：origin在捕获时冻结route、来源快照、access版本和debug token；`runWork`用真实`ActionService.offer/run`持久候选，业务返回值由内存deferred原样返回（不把ActionService的outcome当业务返回值）。同一dedupe键在途共享一个业务promise，终态不重放；`joinExisting:true`且同route时复用父scope，避免同route父action等待后台自锁。
- 事件驱动pump按`priority`降序、`notBefore`升序、`candidateId`排序；全局并发取`generation.maxConcurrent`（默认2，1–8），同route1槽由`ActionService`保证。槽满、未到执行时间、被同route占用时保留pending，只由settle/取消/notBefore/TTL事件推进，不再用120–300ms轮询；同route占用用真实`#routeInflight`判断并跳过，其他route立即启动；abort后远端未settle仍占槽，settle后才推进；TTL/取消/关闭结束等待方。旧pending/selected/running由`ActionService.recover()`收敛，不重放。
- scope提供`origin/config/signal/context/debugToken/support`、作用域化`chat/webSearch`、`beforeSend/beforeSideEffect/beforeCommit/canLearn`。预算包装在`sched`上下文内执行，route/bucket/requestId随`AsyncLocalStorage`；发送/副作用/提交前复检暂停、route阻断、接管、来源/access版本和debug token当前性。debug关闭/更新/过期时业务promise明确拒绝，后台学习不落盘，但已发送与已受理费用保留。
- 支持：`classifySupport`+`decideSupport`从真实入站事件进入；全局暂停/接管/平台不可用/恢复门/采集不允许时抑制；危险且模型或预算不可用给`local_support`并只允许本地fallback；普通夜间聊天按关系亲密度与`ActivityService.nightContact`判夜，危险绕过；受限名单/本机对话不泛化放开。唯一受控例外是“已按采集门合法登记 + 互动被名单/@范围拒绝 + 本地明确危险”：只走本地fallback，不读history、不调工具/模型、不做普通学习；self/bot/未@/未采集/paused/restore/platform/route拒绝仍零发送。被动消息在`beforeSend`后由`Engine.beforeDelivery`再次复检。
- 关系/作息/活动：`RelationshipService`、`RhythmService`、`ActivityService`成为正常关系、作息、夜间联系/关心/takeover的单一权威；旧`level`不×100，`migrateKnownContacts`只对identityLinks能明确映射的旧画像做`known`接续，不改分数、不重开印象；identity合并把旧主体关系来源移到survivor；拆分只用原来源事件可证明归属于被拆link的sourceKey调用`RelationshipService.splitUser`，无法证明时不猜、不转移其他link来源，保留受限legacy并记日志。来源删除/撤权投影同时失效关系与活动派生。关心接触登记一次`unresolved`，用户新接触解决；claim/发送仍由FollowUp真实路径完成，未知交付保持claimed不盲重发。
- `src/index.js`注入：`Stage3Hub`晚绑定供早构造消费者使用；`Engine`、ChatExit、Memory、ConversationState、UserUnderstanding、FollowUp、Autonomy、QzonePublisher、QzoneComments、Stickers均获得真实stage3；`activityRef`指向`ActivityService`（旧`ChatActivityTracker`仍只管空闲终止）；空间/自主使用真实bot selfId构造的route，未连接时明确`STAGE3_NO_ROUTE`；入站消息按真实sourceKey幂等写入hub活动。
- 实际发送链：远程主回复由`createReplyFlow.runPassive`在合法入口创建passive候选，真实typing/生成/慢发送/历史提交期间一直持有同route槽；`Engine._stage3Run(joinExisting:true)`复用该scope，不再提前释放scope/ALS/debug/槽位。`deliverReply`在延迟后、真正`send`前调用`beforeFirstSend`，其中先执行原`beforeSend`（batcher）再`Engine.beforeDelivery(reply)`；后者按turn的stage3Token复检来源/权限/debug token，抛错则放弃发送。分段/HTTP finish/已sent记录仍由原delivery/journal负责，不把取消当未发送；本机local不创建passive候选。
- 自测：新增`test/stage3-assembly.test.js`共18项，使用合成SQLite、真实`ActionService`/`ActivityService`/`RelationshipService`/`RhythmService`/`Stage3Hub`和真实`MemoryManager`，覆盖业务值/候选落盘、joinExisting、priority、global2/route1、abort占槽、notBefore、debug允许发送但拒绝学习、debug取消、夜间与危险绕过、无route明确skip、dedupe共享、scope预算上下文、local_support、canLearn、真实记忆写入、关心登记/解决、暂停零调用。边界修复新增`test/stage3-boundary-fixes.test.js`共5项：同route占用不重复run且其他route不饿死、真实replyFlow慢发送/第二同route等待、受限危险入口本地支持与self/未采集仍拒绝、`deliverReply`名单拒绝只放行本地支持、拆分只迁移可证明来源；受影响既有63项与相关24项通过。未跑全量`npm test`/`npm run check`（父会话阶段末各一次），未做真实QQ/AI/部署/Windows/Mac验证。

协作记录：修复代理披露命令写文件曾被策略拒绝后改用edit继续，未遵守“拒绝即停”；拒绝原文未保留。父会话暂停并说明，用户确认“按原权限收尾”，仅维护文档和git，不重试拒绝命令、不增代理或验证；不将此批记为无权限异常。

已知遗留：真实供应商与真实QQ账号态下的端到端仍未跑；`Autonomy`/空间own tick在bot未连接时按合法route缺口明确skip，不伪造来源；identity拆分仅迁移可证明归属的来源，无法证明时关系保留受限legacy（不猜测、不转移其他link来源）；`QzoneComments`own tick的route来自真实bot账号而非具体post，合法但来源证据弱于mention；本机local聊天只写旧活动状态、不写hub活动（不参与夜间/关心）；旧`ChatActivityTracker`与hub activity并存，前者只管空闲终止。
