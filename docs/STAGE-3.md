# 阶段3：统一候选、预算、关系作息、支持与调试

## 当前状态（2026-11-09）

阶段3实施中，尚未完成。基线为`4b1fb150f1e8c583b6433ee2ccecfd3d55cda043`；阶段2已完成的身份/来源/ACL/恢复及实际送达规则继续有效。第二批共享运行层已落地并接入`src/index.js`，但真实生产者触发、后台拒提交、全链调度和关系接续仍未完成。没有启动真实服务、真实QQ或付费AI，也没有做部署验证。

## 修改前备份

- 完整归档：`backups/stage3-20261109-4b1fb15.tar.gz`，包含项目（仅排除递归backups），未覆盖已有文件。
- 大小2660406字节；SHA-256 `1dfc98606627873e656072bc5dc61cac35f2725f32b2f94b8a9562309ebc0d34`。
- `tar`与一次`gzip -t`退出均为0。归档可能包含运行秘密，不纳入git或公开分发。

## 第一批：独立底座已完成（生产接线尚未完成）

| 任务 | 计划交付 | 目前边界 |
| --- | --- | --- |
| T01 | 已实现预算预占/受理/结算、未知费用保留、AI usage返回；12项定向通过 | 006尚未注册，尚未接实际供应商调用者 |
| T02 | 已实现来源化关系、同人格共享日计划、会话/夜间/关心活动；9项定向通过 | 007尚未注册，尚未替换既有JSON决策与业务触发 |
| T03 | 已实现支持纯分路、内存debug会话与撤销token；10项定向通过 | 尚未接管理API及真实发送/学习取消 |

三个任务写入路径独立，使用原生`deepseek-official/deepseek-flash`和`reasoning_effort=max`；宿主未回显实际backend元数据，不额外声称已核验实际路由。新增迁移本批不注册，不因独立模块可调用便宣称阶段3已经生效。

## 第二批：共享运行层已接线（2026-11-09）

本批在独立底座上增加运行接口，不重写已可用的底座：

- 迁移`006-budget.js`、`007-rhythm-relationships.js`和新`008-actions.js`已在`src/storage/sqlite.js`的`MIGRATIONS`注册；单进程仍只走`SqliteStorage`写屏障和同步事务。启动恢复顺序为：交付计划`recover()`→预算`recover()`→动作候选`recover()`→`gate.setReady(true)`；旧`selected`终止为`cancelled`、旧`running`收敛为`unknown`，不重放。
- `src/hub/actions.js`：持久候选（`dedupe_key`唯一、固定优先级support100/direct80/continuation60/followup40/proactive20、TTL、来源引用、input/access/permission/debug版本），执行器只在内存。`offer/run/cancel/cancelForDebug/recover/status/close`；同route最多1个、全局默认2（`generation.maxConcurrent`，1–8）；abort或cancel后未settled仍占槽；pending/selected可取消，running只发abort并记`slotReleased:false`；不取消`sent/sending/unknown`投递。执行前及开始/发送/副作用/提交阶段复检来源、暂停/阻断、接管和debug token。
- `src/hub/budgeted-calls.js`：包装`ai.chat`和`WebSearchClient.search/fetch`。每次真实调用先生成独立`requestId`并预占；usage/价格/币种任一未知时保留`null`并结算为`uncertain`，不把未知当0。价格单位是微货币/百万token、微货币/张；配置在`budget.prices.chat`、`budget.prices.models[model]`、`budget.prices.webSearch`。普通输出默认1024（128–8192），调用方或模型配置更低时保留更低值。
- `src/hub/runtime-context.js`：用`AsyncLocalStorage`携带route、bucket、source、action/turn、debug token和版本；不保存提示词或token正文。无上下文的付费调用标为`unattributed`，但仍记账。
- Debug API（本机Console Bearer+Host/Origin不变）：`GET /api/debug/status`、`POST /api/debug/start`、`PATCH /api/debug/:id`、`POST /api/debug/:id/stop`。默认30分钟（1–120）、`ignoreCost=false`；debug活动时`POST /api/config`返回409 `DEBUG_CONFIG_LOCKED`，但`/api/pause`、名单/暂停/恢复等停止控制仍可用。撤销时同步失效旧token，再取消候选/pending投递/延时队列，不等在途回执。
- `src/index.js`注入：`BudgetService`（策略随route debug overlay）、包装后的`chat`/`webSearch`、`MemoryManager`和`UserUnderstanding`的chat、`Engine.chat/reviewChat`；`Engine.handle`经Proxy建立事件上下文；关闭时先关debug和actions。`/api/status`暴露只读debug状态。

定向测试共18项全部通过：迁移注册与恢复2、动作并发/去重/恢复4、预算预占/结算/未知/联网7、debug撤销/API2、运行上下文与动作子调用3。实际命令与日志见`.harness/stage3-runtime/RUNTIME/self-test.md`。未跑全量`npm test`/`npm run check`，未做压力或额外模型review。

仍未接线：真实生产者尚未调用`offer/run`或稳定提交`registerExecutor`；回访、定时空间/评论、表情、退出判断、自主等旧路径仍直接使用自己的chat或调度，没有逐项接入预算上下文；关系/夜间支持尚未替换既有业务决策；Web界面没有debug控制表单；account/global debug scope只有实现和route级HTTP测试。以上留给下一任务，不在本批宣称完成。

## 第三批：独立消费者改造进行中（2026-11-09）

在`b0b12b6`上冻结共同DI契约，由四个非重叠任务并行消费：主会话/退出判断、后台记忆/摘要/画像、回访/自主/空间发布、表情分类/空间评论。每路只改自己的旧模块和专用测试，使用原生DeepSeek Flash max，不共享同Run新helper，也不改共同index/config/底座。四路原生closing均已返回：T01会话/退出94项、T02学习46项、T03主动63项、T04资源64项定向通过，共267项，其中新增44项。没有重复执行子代理自检或跑阶段末全量检查。主会话抽检真实Engine本地支持路径的零history/模型、实际sent引用与零正常学习；新增消费者DI整体边界核对未发现需重写的冻结契约bug，但不把假facade当生产已组装。

契约区分原捕获origin、实际已发送事实与正常学习：debug关闭不得把原任务刷新成normal，不能抹掉已发生费用/交付；新学习和未发副作用必须复查原来源/权限。各路以假注入验证自己的真实调用点；完整facade/统一选择排队、生产构造器注入及实际小集成，由四路结束后的单写者组装。未完成该组装前仍不能宣称阶段3全链生效。

## 后续共享链

第二批已建立统一actions/供应商预算/管理与恢复接口，并接Engine、记忆/画像和联网边界；回访、空间/评论、表情、退出判断、自主等旧生产者的上下文与触发仍待下一任务接入。未接完前不能宣称所有付费尝试和外发均受新机制约束。

关键边界：未知费用不是零；取消可能已受理的请求不释放成零；支持预算属于共享总额；有效已付费回复发送不再取生成额度。关系不能授权限，debug不能越过身份/名单/来源/暂停/接管/恢复门；overlay只在内存，真实入账、发送和费用仍保留。

不提前实现阶段4–8的Engine重构、新群社交/表达/媒体或UI，不扩大原采集与主动权限。

## 检查与未验证

本批三个原生closing Result均已返回，定向共31项通过（12+9+10），未跑阶段末全量`npm test`/`npm run check`。主会话按小Run抽检预算10、两路各占7仅一次真实调用及最终日志；核对写入边界无越界，做一次独立底座整体契约边界review，未发现需改写的确证bug，未重复执行子代理自检。子代理保留其失败修复日志，不把早期失败隐去。

后续阶段末既有`npm test`/`npm run check`各一次，失败只做对应定向修复；新增实际接线的边界需在收尾核对，不重审可用的底座或另加模型审查。不默认增加实机/压力测试。未知费用与供应商账单可能不一致；本地支持词表有误报漏报；旧关系/活动尚未迁移、全链预算及debug学习隔离尚未生效。配置、实际接线与最终检查会随实施维护，不把目标当作现状。
