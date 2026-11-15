# 阶段5：表达、轻互动与真实送达（A1–A5完成）

> 本文是阶段5当批记录，保留当时的实现、验证与限制；后续阶段已改变部分边界。当前框架名为 bot-clotho（内部默认人格仍为 Alice），现行使用与维护见 [README](../README.md) 与 [维护指南](MAINTENANCE.md)。文中提到的开发时内部日志/自测记录未随仓库提供；涉及许可与 push 的表述均为当时状态。

## 当前状态（2026-11-13）

阶段5代码、合成回归与文档完成；六个原生Flash max实例均已结束，预算6/6后用户明确仅原范围收尾，不加预算/代理/全量检查或第二review。F1–F6已定向修复并抽样验收，主会话未改业务代码；真实QQ/NapCat/付费AI/部署仍未验证。

S5A 已完成 A1（有序表达单元与保护性本地格式化）及 A5 随批的“真实消费者消费 + 最小资源归一/拒绝”部分。真实 `Engine` 的主回复成功分支已经消费新模块：模型输出若是普通文本，就按单 text 计划本地格式化；若带可选 `[[alice-units]]` 信封，则按同一次生成给出的有序 text/face/image 单元生成可信计划。旧 `reply.text/faces/images` 保持兼容，`reply.expressionPlan` 是新接口。表情 claim 现在返回可信 `resource` 引用；裸 `send_image` URL 因没有既有可信解析边界而明确拒绝，不再进入旧发送器。

S5B 随后完成了 A2 的本批范围：主回复与 ChatExit 已经通过唯一 gateway 逐单元实际发送、逐单元核验、取消未开始单元，并按真实 sent/failed/unknown 结果写入既有 SQL 投递账本；Engine 原来的 assistant 投递提交实现已迁到唯一提交服务，`Engine.commitTurn/commitDeliveredTurn` 只做兼容转发。FollowUp、绑定控制与本机 HTTP 已在 S5B-CONSUMERS 中接入同一 gateway（见下节）。S5C 已完成 A3 的本批范围：普通闲聊的本地可逆错字、自身已发送消息的真实撤回、撤回成功后的来源/读路径失效与正确文本补发。S5D 已完成 A4 的本批范围：每平台/群私聊的 typing/recall/poke/reaction 能力声明、明确指向本 bot 的可信拍一拍回拍与群 @ 的有限本地 reaction、`message_sent` 安全关联与可核验外部客户端接管，并接入真实 listener/ingress 与既有 gateway/账本。真实 QQ/NapCat、付费 AI、服务启动与部署仍未验证。

五个原生实例结束后，阶段末仅一次 `npm test` 为689/689（fail/cancel/skip=0），`npm run check`退出0。此为最终修复前证据；唯一新增边界核对确认F1/G1首次绑定缺attempt、F2撤回外层timeout提前结算、F3图片资源未逐unit复核、F4轻互动未过Hub统一门、F5回拍planId永久复用、F6旧sticker自消息漏匹配。随后 FINAL-FIXES 定向修复已落实六项（见下节），修后只跑直接受影响子集 9 个文件 88/88、新增定向文件 3/3已包含于88、不能另加，未再跑全量，不能据全绿就声称真实平台验收；全量 689/689 与 check 0 仍只描述修复前基线。以下为历史批次定向小测试，不可跨批相加；S5D新增单文件3/3另有子集124/124，自测“是否含新3”口径与命令清单不一致，父不合计两数。S5B 上游批次受影响子集 179/179 通过（含 6 项新增，既有 173 项）；S5B-CONSUMERS 另跑 7 个受影响文件 76/76（见下节）；S5C 新增 7 项撤回/错字测试，受影响子集 9 个文件 60/60；S5D 新增 3 项跨边界测试，受影响子集 13 个文件 124/124。这些批次不累加。12 个改动源码与新增测试的 `node --check` 通过；S5D 改动源码与新增测试的 `node --check` 另均通过。

过程偏差：S5B代理两次用Python heredoc修改新增测试，违反已约定的read/edit编辑方式，已在自测记录及父状态保留并告知用户；未发生权限拒绝，也不声称全程编辑方式合规。S5B-CONSUMERS另披露多次以只读sed查看片段，S5C披露数次只读shell grep取行号，均违反read/grep工具约定，未用于写项目。S5D披露多次只读shell grep/sed（PRD、`gateway/correction.js`、`message-batcher.js`、`test/integration-wiring.test.js`、`package.json`、`test/gateway-correction.test.js` 及行号定位），无权限拒绝、未用于写项目。S5C未报告权限拒绝或写入方式偏差。未额外重写可用实现或重跑全量；后续实例禁止以shell/Python/inline JS写项目文件。FINAL-FIXES 实例披露以只读 shell grep/sed/ls/wc 辅助定位测试与源码片段，未用于写项目；源文件编辑均为 read 后 edit 或新建 write，无权限拒绝。

历史缺口G1已关闭：消费者批次曾在首次未登记route时发送但没有持久attempt，父会话据此将其验收改为partial，并传播到后续批次；不能用当时76项通过替代验收。FINAL-FIXES复用最小route元数据幂等登记，首条控制回复在adapter调用前已有脱敏plan/unit/begin/attempt；登记失败不外发、不采集控制命令正文或扩大身份权限。`test/consumer-gateway.test.js` 正向断言通过，此项现已解决，不再是pending。其余最终限制见“FINAL-FIXES／剩余限制”。

## S5B 完成范围（2026-11-13）

本批把主回复与 ChatExit 的真实发送、取消、逐单元落账与历史提交收敛到 gateway；`createReplyFlow` 只保留协调职责，旧 `src/delivery.js`/`src/typing.js` 仅兼容转发。

| 文件 | 职责 |
| --- | --- |
| `src/gateway/delivery.js`（新） | 唯一发送实现：既有延迟/分段语义、`ConversationDeliveryQueue`、表达计划校验、逐单元发送与取消、legacy 兼容计划 |
| `src/gateway/typing.js`（新） | 原 typing 实现迁入；`src/typing.js` 只 re-export |
| `src/gateway/commit.js`（新） | 唯一历史提交 authority：`commitTurn`、`commitDeliveredTurn`、`createDeliveryCommitService` |
| `src/index.js` | `createReplyFlow`：计划选择、每单元 access/takeover/能力复核、真实发送后提交、活动计时 |
| `src/engine.js` | 构造 `this.deliveryCommit`；旧提交方法只转发；chatExit/错误分支补 `media`/`resource` |
| `src/storage/delivery.js` | unit payload 最小扩展：text/face/image；旧的文本类 kind 保持 `payload.text` 校验 |
| `src/delivery.js`、`src/typing.js` | 仅 re-export，避免本批一次性迁移其他消费者 |
| `test/gateway-delivery.test.js`（新） | 6 项真实 Engine/SQLite/Hub → gateway 定向测试 |

### 接口

- `src/gateway/delivery.js` 导出：`ConversationDeliveryQueue`、`deliveryCapabilities(channel)`、`validateExpressionPlan(plan,{event,capabilities})`、`replyForUnit(reply,unit)`、`deliverExpressionPlan({queue,key,event,reply,plan,...})`、`deliverPlannedReply({queue,key,event,reply,segments,...})`、`buildCompatExpressionPlan({reply,event,access,sourceSnapshot,inputVersion,maxUnits,now})`，以及原延迟/分段/失败分类函数。
- `deliverExpressionPlan` 返回值含 `status`（`sent`/`partial`/`suppressed`/`failed`/`unknown`）、`sentSegments`、`sentUnits`、`planId`、`unitIds`；`partial` 带 `reason`（`stale_access`/`cancelled`/`plan_expired`/`untrusted_media` 等）或 `failureKind`。FINAL-FIXES 起可选传 `verifyResource(unit,index)`：每个 unit 在真实平台调用前异步复核，image 还要求可信 `resource.id`；不通过则 `untrusted_media`，已 sent 单元保留。
- `src/storage/delivery.js` 新增 `ensureRoute(route)`：幂等登记最小 route 元数据（五元组，enabled=1），供控制面首次回复在 adapter 调用前落脱敏 attempt；route 已存在不覆盖。
- `src/gateway/commit.js` 导出 `commitTurn(engine,reply,{assistantUnitId})`、`commitDeliveredTurn(engine,reply,{assistantText,assistantUnitId,userTexts,final})`、`createDeliveryCommitService(engine)`；`Engine` 构造时创建 `deliveryCommit`，两个旧方法只调用它。
- `createReplyFlow({...,isTakeover})`；`deliverReply` 在有 `reply.expressionPlan` 时严格按单元顺序发送，无计划且无媒体的纯文本仍走既有分段兼容，带媒体的旧回复用 `buildCompatExpressionPlan`。ChatExit 表情通过 `images` + `media[{dataUrl,resource}]` 形成 image 单元。

### 行为

- 每个单元真实调用平台前复核：route/bot/conversationKey 与计划一致、`expiresAt` 未过期、适配器能力声明、`readGate.access` 版本与来源快照当前、`policy.paused`/名单/route blocked、人工接管。失败只取消尚未开始的 pending 单元；已 sent 的事实不回滚。
- 发送开始后不再用 AbortError 与平台调用竞速：取消只影响尚未开始的单元，在途调用必须 settle 后按真实回执写 `sent`/`failed`/`unknown`；未知结果不重试，崩溃恢复不重放。
- assistant 历史只引用已确认发送的 text 单元（带 SQL `unitId`）；图片/表情没有伪造文本，不写 assistant 正文。user 原始事实只在同一 turn 首次提交写一次；`final` 时才做会话状态/记忆收尾。
- typing 仍只在 OneBot 私聊、按会话计数续期，失败不影响正文；HTTP prepare/finish 两阶段、FollowUp/绑定控制/LocalChat 本批未改调用面。

### S5B 测试

以下为等价的项目根目录命令；当时在开发时任务目录执行、`TMPDIR=<own tmp>`，具体记录为内部证据，未随仓库提供：

- `node --test test/gateway-delivery.test.js`：6/6（三单元顺序与逐条账本、第二段 unknown、在途取消、第一段后权限失效、legacy 纯文本、ChatExit 表情）。
- 受影响子集 13 个文件 179/179：`delivery`、`typing`、`reply-flow`、`persistent-delivery`、`chat-exit`、`core`、`stage3-boundary-fixes`、`stage3-conversation`、`stage4-context`、`stage4-persona-quality`、`integration-wiring`、`follow-up` 与本批新文件。
- 8 个改动源码文件 `node --check` 均退出 0；`npm test`/`npm run check` 未运行（阶段末由父任务统一执行）。

## S5B-CONSUMERS 完成范围（2026-11-13）

本批把 FollowUp、绑定控制与本机 HTTP 接入 S5B 的唯一 gateway/队列/投递账本/提交服务，不新增第二发送器或第二套历史提交。

| 文件 | 职责 |
| --- | --- |
| `src/follow-up.js` | 用调度时保留的 route/access/source/inputVersion 构建单 text 计划，经 `deliverPreparedPlan` 发送；assistant 历史只引用实际 `sentUnits` 的 text 与 SQL `unitId`，unknown 不重发、不写历史 |
| `src/hub/binding-commands.js` | 绑定响应改走 `ConversationDeliveryQueue` + `deliverExpressionPlan`；明文令牌只在内存 `send` 参数中交给适配器，持久 `delivery_units.payload_json` 只写 `{text:"[redacted]",redacted:true}`；控制文本用 `verbatimText` 保持可执行空格 |
| `src/hub/local-chat.js` | `prepare` 只构建内存计划并返回 `{payload, deliver}`，不再提前 `recordSent`/写历史；`deliver(write)` 由 HTTP 写出回调驱动，finish 成功后 gateway `recordSent` 才 `commitDeliveredTurn` |
| `src/server.js` | `/api/chat` 新增 `prepared.deliver` 分支：写出前断开标 `confirmedNotExecuted`，写出后 close/error 标 `dispatched`（unknown）；旧 `payload + finalize` 分支保留兼容 |
| `src/index.js` | `createReplyFlow` 新增 `deliverPreparedPlan(adapter,event,reply,options)`，复用同一 `ConversationDeliveryQueue`、readGate 版本/来源复核与 `adapter.send`；生产接线把共享 `journal`/`delivery` 注入绑定与本机服务 |
| `src/gateway/delivery.js` | `deliverExpressionPlan` 新增可选 `unitDescriptor`（持久 payload 与内存 payload 分离，默认行为不变）；计划创建失败附带稳定 `code` |
| `src/gateway/expression-plan.js` | `buildExpressionPlan` 新增 `verbatimText`（默认 false）；仅可信控制命令跳过保护格式化 |
| `src/storage/delivery.js` | `hasRoute(routeId)` 与最终 `ensureRoute(route)`：首次控制回复幂等登记最小route元数据，并正常脱敏落attempt；不再允许无账本外发 |
| `test/consumer-gateway.test.js`（新） | 3 项真实 SQLite + 绑定 router + gateway 队列测试：令牌明文实际送达而持久/失败回显/日志脱敏；route 未登记时仍发送且不落计划（FINAL-FIXES 后改为幂等登记并落脱敏 attempt） |
| `test/integration-wiring.test.js` | 本机 `prepare` 不建计划、`deliver` 后 sent + 历史；写出前断开不落 sent/历史，写出后断开为 unknown 且不提交 |
| `test/server.test.js` | `deliver` 分支在响应 finish 后只确认一次 |
| `test/stage3-proactive.test.js` | 扩展 FollowUp 断言：交付收到显式单 text 计划，历史使用 `sentUnits` 的真实文本与 `unitId`，不是草稿 |

行为边界：绑定失败时平台错误正文只在内存中可见，持久 attempts 只写稳定 `error_code`，日志只记错误码；绑定保持原有控制面权限（`canDeliver`/gate/paused），不套普通人格睡眠或亲近度门，也没有新增绕门。FollowUp 的 plan.source 仍以路由与调度来源为准，来源正文/权限由 gateway 的 `sourceEventIds` 与 `deliverPreparedPlan` 的 readGate 复核；HTTP 的一个响应只对应 gateway 的单 text 单元，不伪造多次请求/客户端 ACK/平台消息 ID。

### 测试

以下为等价的项目根目录命令；当时在开发时任务目录执行、`TMPDIR=<own tmp>`，具体记录为内部证据，未随仓库提供：

- 7 个受影响文件 76/76 通过：`gateway-delivery`、`follow-up`、`governance-runtime`、`integration-wiring`、`server`、`stage3-proactive` 与新 `consumer-gateway`。其中新增 6 项（consumer-gateway 3、本机未写出 1、本机写后 unknown 1、HTTP deliver 1），并扩展 stage3-proactive 的 FollowUp 断言。
- 8 个改动源码（`gateway/delivery.js`、`gateway/expression-plan.js`、`storage/delivery.js`、`hub/binding-commands.js`、`hub/local-chat.js`、`server.js`、`follow-up.js`、`index.js`）`node --check` 均退出 0。
- 未运行 `npm test`/`npm run check`/全量矩阵；这些数字不与其他批次相加。

## S5C 完成范围（2026-11-13）

本批把“普通闲聊的一处可逆错字”和“自身已发送消息的真实撤回/纠正”接入唯一 gateway；不复制发送、事实、来源或历史提交实现，也不做 S5D 的拍一拍/reaction/自消息匹配/接管。

| 文件 | 职责 |
| --- | --- |
| `src/gateway/typo.js`（新） | 只复制一个句末语气词（`吧/呢/啊/呀/嘛/哦/啦`）：纯中文 4–60 字、避开保护格式与时间/金额/地址/否定/危险/控制语境；`applyTypo` 返回可见错字 + `{position,char}`，`revertTypo` 只按该位置删除一个字符，不猜正文 |
| `src/gateway/expression-plan.js` | `buildExpressionPlan` 新增可选 `typo`；概率只在该可信计划构建时决定一次，计划只持久 `{unitOrdinal,unitId,position,char}`，可见正文仍是带错字的唯一正文 |
| `src/engine.js` | 仅最终模型回复、OneBot、普通 support、无工具/动作/媒体时允许 typo；工具耗尽/动作结果分支不制造错字 |
| `src/gateway/correction.js`（新） | 撤回/纠正协调器：校验计划 typo、同一 route、本 bot 已 sent text 单元与真实平台 ID；调用适配器撤回；按真实结果写 recall 事实；只有平台撤回成功且来源投影成功后才补发正确文本；支持按 scope 取消未开始纠正、对在途调用等待真实 settle |
| `src/adapters/onebot.js` | 新增 `recallCapability(event)` 与 `recall(event,messageId)`：经既有 `call` 走 `delete_msg`，标注 `implementation:"napcat"`；无独立网络/发送实现 |
| `src/adapters/qq.js` | 未声明撤回能力；官方 QQ 纠正记录 `recall_unavailable`，不伪造成功 |
| `src/security/read-gate.js` | 投递行除原来源可读性外，再按 `routeId + platformMessageId` 的来源状态过滤；已撤回的 assistant 行不再进入普通上下文 |
| `src/storage/delivery.js` | 新增 `recordRecall`：只对已 sent 单元追加一条 attempt 事实（`recall_succeeded/failed/unknown/unavailable`），不改写原 sent 正文/状态/审计，重复同事实幂等、不同事实冲突 |
| `src/gateway/delivery.js` | 真实回执 ID 统一转非空字符串后再落账，修复 OneBot 数字 `message_id` 导致 sent 被记 unknown、无法撤回的问题 |
| `src/gateway/commit.js` | 新增 `appendDeliveredCorrection`：纠正文本作为新 sent unit 的 assistant-only 历史，不重写原正文、不重复 user 轮、不触发学习 |
| `src/config.js`、`src/hub/debug-session.js` | `gateway.typoProbability` 默认 0、校验 0–0.1；调试白名单同名 number 覆盖，硬保护规则不随 debug 移除 |
| `src/index.js` | `createReplyFlow` 在 sent 且计划带 typo 时调用协调器；`deliverPreparedPlan` 复用 fresh access/source/TTL；debug `onInvalidate` 取消该 scope 的未开始纠正 |
| `test/gateway-correction.test.js`（新） | 7 项 Engine/SQLite → gateway + 假平台撤回定向测试（受控scope注入，不据此声称完整Hub ingress已验证） |

### 撤回/纠正行为

- 只有当前完整 route/bot、本 gateway 实际 sent 的 text 单元、且账本保存了真实平台消息 ID，才可能调用 `delete_msg`；模型文本、用户消息、其他 bot/route 的 ID 一律不猜、不撤回。
- 能力缺失：记录 `recall_unavailable`，返回 unavailable，不补发、不声称撤回；能力声明来自适配器，OneBot 的 NapCat 实现仍属真实平台未验证。
- 平台调用开始后等待真实 settle：成功记 `recall_succeeded`，明确未执行记 `recall_failed`，超时/无法判定记 `recall_unknown`；failed/unknown 不重放、不创建撤回墓碑、不补发。
- 只有撤回成功并完成 `sources.invalidate(kind:"recall")` 投影后，才从原可见正文删除一处插入字符、用 `deliverPreparedPlan` 发送新的单 text 单元；新单元仍按当前 access/来源/TTL 复核，成功后才以新 unitId 写 assistant-only 历史。正确原文不建缓存、不用于复活已撤回 source。
- 新输入/debug 停止可取消尚未调用平台的纠正；已开始的平台调用不被 Abort 打断，结果仍如实落账；撤回已成功但补发前被取消时只保留撤回事实，不重放。

### S5C 测试

以下为等价的项目根目录命令；当时在开发时任务目录执行、`TMPDIR=<own tmp>`，详细命令/退出码/失败修复见当时的内部自测记录（未随仓库提供）。

- `node --test test/gateway-correction.test.js`：7/7（默认 0 与保护文本、可逆错字、真实 Engine 撤回成功→来源失效/历史隐藏/补发、failed 与 unknown 不假成功不重放、能力缺失 unavailable、开始前取消、在途取消仍落账）。
- 受影响子集 9 个文件 60/60：`gateway-correction`、`gateway-delivery`、`delivery`、`persistent-delivery`、`read-engine`、`source-governance`、`consumer-gateway`、`stage3-runtime-debug`、`onebot-normalize`。
- 12 个改动源码 + 新测试 `node --check` 均退出 0；`npm test`/`npm run check` 未运行。
- 真实 QQ/NapCat `delete_msg`、真实 HTTP 断开、崩溃恢复、付费 AI 与阶段末全量验收均未验证；测试使用假发送/撤回 adapter，不声称真实平台回执。

## S5D 完成范围（2026-11-13）

本批把 A4 的轻互动、自消息匹配与接管接进既有 gateway/账本：能力声明按平台与群/私聊分别标注，缺失能力诚实返回 unavailable；拍一拍回拍与群 @ 的 reaction 都是本地固定动作，不新增 AI 或聊天轮次；`message_sent` 只作为关联事实，不冒充当普通用户消息。

| 文件 | 职责 |
| --- | --- |
| `src/adapters/interaction-capabilities.js`（新） | 统一能力形状 `{supported,action,implementation,label,reason,scopes}`；NapCat 实现明确标 `implementation:"napcat"`、`label:"NapCat 扩展（非 OneBot 标准）"`；`capabilityAllows` 只按 supported + scope 放行 |
| `src/adapters/onebot.js` | `interactionCapabilities(event)`：typing 仅私聊（`set_input_status`）、recall（`delete_msg`）、poke（`friend_poke/group_poke`）、reaction（`set_msg_emoji_like`），均标 NapCat；新增 `poke(event,targetId)`、`react(event,messageId,emojiId)` 走既有 `call`/guard；`recallCapability` 复用同一能力表；`CHAT_ACTION_POLICY` 加入三个新 action；`_handleMessage` 接收 `message_sent`，notice 接收 `poke` |
| `src/adapters/onebot-normalize.js` | `normalizeMessageSentEvent`：只产生空正文、`selfMessage:true`、完整 route/bot/目标与真实平台消息 ID；`normalizePokeNotice`：只产生可信拍一拍事实（poker/target/group） |
| `src/adapters/qq.js` | 官方 QQ 四能力全部 `supported:false`、`reason:"qq_official_unsupported"`；`recallCapability` 委托能力表；不伪造 typing/poke/reaction |
| `src/gateway/self-message.js`（新） | `createSentMessageRegistry` 记录未落账控制面发送的回执前窗口；`classifyMessageSent` 按 route+bot+真实平台 ID 关联 SQL sent/attempt/在途；`createMessageSentHandler` 仅 external_self 时接管并登记来源 |
| `src/gateway/takeover.js`（新） | `gateway.takeoverMinutes`（默认 15、整数 1–120）；复用 `ActivityService.setTakeover`；只取消当前 route 的未开始单元/队列/批次/纠正，在途保持真实 settle；`release` 用 `until:null` |
| `src/gateway/interactions.js`（新） | 拍一拍回拍与有限 reaction：真实 delivery plan/attempt/journal（`begin→recordSent/recordFailure`），复用 per-route 队列与既有门，固定冷却/确定性去重，零 AI |
| `src/index.js` | 真实 receive 分支：`message_sent`、`poke`、群 @ reaction；只对 external_self 登记空正文回声；接线的服务共享同一 journal/queue/activity/readGate |
| `src/storage/delivery.js` | `createPlan` 接受 poke/reaction 单元 payload（不含聊天正文）；新增按平台 ID 查已 sent 单元、查未决消息单元、查最早消息计划时间 |
| `src/message-batcher.js` | `cancelRoute(key)`：清 pending、标记 dropped 并中止未提交生成；已开始的真实调用仍等待结果 |
| `src/hub/binding-commands.js` | 可选 `registry`：控制面发送在 journal 无 route 时登记内存回执窗口，供 G1 首次绑定回声关联，避免误判外部 |
| `src/config.js`、`src/hub/debug-session.js` | `gateway.takeoverMinutes` 默认 15、校验 1–120；debug 白名单同名 integer 覆盖，不能关闭安全门 |
| `test/gateway-interactions.test.js`（新） | 3 项真实 normalize/ingress/Hub/Activity/SQLite + 假平台跨边界测试 |
| `test/onebot-normalize.test.js` | `message_sent` 从“协议垃圾”改为安全关联事实；不可证明目标的样本仍为 null |

### 能力与本地轻互动

- 能力声明与实际 adapter 方法一致：OneBot 的 typing/recall/poke/reaction 全部标注 NapCat 扩展，不是通用 OneBot 保证；官方 QQ 一律 unavailable；缺失能力返回 unavailable，不发送、不等待超时、不伪造成功。
- 拍一拍只在 notice 明确指向本 bot、poker 非本 bot/非配置 bot 名单、route 已登记、名单/pause/接管/debug/来源/平台门均通过时回拍一次；同一 route+poker 60 秒冷却，不拍自己、不形成 bot 互拍循环。
- reaction 只对当前 route 内、明确 @ 本 bot、来源仍 current 的群消息，使用确定性 emoji，同一 route 10 分钟冷却；私聊与未 @ 消息跳过，不根据模型文本猜平台消息 ID。
- 两种轻互动都经 delivery plan/attempt/journal 与 per-route 队列；固定回复不在 plan 中携带聊天正文，不调用 Engine/AI、不写聊天历史/记忆、不产生用户消息。

### message_sent 关联与接管

- 分类结果：`program_confirmed`（真实平台 ID 命中本程序 sent 单元，或内存回执窗口命中）、`external_self`（已登记 route、bot 匹配、无在途/未决、回声晚于首条消息计划）、其余一律 `uncertain`（未登记 G1 route、回执前在途、unknown、bot 不符、缺平台 ID、时间早于账本等）。
- 程序自身回声只被关联，不写入 assistant 事实、不触发学习/聊天回复/接管；echo 先于 RPC 回执、崩溃无 ID、超时或重启都不会被洗成 human，读取未决单元后仍保守 uncertain。
- 只有可核验外部客户端（不声称自然人）的 `message_sent` 才调用 `ActivityService.setTakeover(until=now+takeoverMinutes)`，取消当前 route 未开始单元/队列/批次/纠正；其他 route 与已开始平台调用保持原状。
- 到期或显式 `release` 后只允许后续新鲜候选，旧稿/旧纠正/已取消单元不重放；接管不阻止合法采集，也不新增控制台页面。

### S5D 测试

以下为等价的项目根目录命令；当时在开发时任务目录执行、`TMPDIR=<own tmp>`，详细命令/退出码/失败修复见当时的内部自测记录（未随仓库提供）。

- `node --check test/gateway-interactions.test.js` 退出 0。
- `node --test test/gateway-interactions.test.js`：3/3 通过（message_sent 关联与 G1/重启未决；external_self 仅接管当前 route/在途保留/到期与 release；poke/reaction 能力、冷却、去重、来源门与零 AI）。首次运行出现模块导出错误和 3 个测试断言失败，均已修正后重跑。
- 受影响子集 13 个文件 124/124：`onebot-normalize`、`adapters`、`adapter-facts`、`delivery`、`gateway-delivery`、`persistent-delivery`、`message-batcher`、`gateway-correction`、`reply-flow`、`consumer-gateway`、`stage5-expression`、`integration-wiring`、`stage3-runtime-debug`。
- 改动源码与新增测试 `node --check` 均退出 0；`npm test`/`npm run check` 未运行。
- 真实 QQ/NapCat 的 `message_sent`、`friend_poke`/`group_poke`、`set_msg_emoji_like`、撤回回执与客户端显示均未验证；测试使用假 adapter/假平台，不声称真实平台回执。

## FINAL-FIXES 定向修复（2026-11-13，基线 3d18378）

只修复边界核对确认的 F1–F6，不扩阶段 6–8、不新增 provider/框架/第二事实库；源文件均先读后 edit，新增测试用 write。

| 缺口 | 修复 | 代表回归 |
| --- | --- | --- |
| F1 首次绑定无 attempt | `DeliveryRepository.ensureRoute(route)` 幂等登记 routes 五元组（不建身份、不采集、不碰正文）；绑定 `#send` 在 route 未登记时先登记，登记失败则不在账本之外外发；成功后 plan/unit/begin/attempt 全部持久脱敏，令牌仍只在内存 `send` 参数 | `consumer-gateway` 3/3：routes 行存在、1 plan/1 unit/1 attempt `sent`、payload 仅 `{redacted:true,text:"[redacted]"}`、全表 JSON 无 token、无 event_locator |
| F2 recall 提前结算 | 移除 correction 外层 `Promise.race`/15s 超时；`started` 后等待真实 `adapter.recall` settle，晚到成功仍 `recordRecall` + 失效原 outbound 来源；已取消的补正以 `cancelled_after_recall` 停止，不再发送 | `gateway-correction` 8/8：虚拟 20s 后仍不结算、release 后 2 次发送且 attempt `recall_succeeded` |
| F3 逐图资源 ACL | `StickerLibrary.verifyResource({id,access})` 只读复用可见投影；gateway 每 unit 发前新增 `verifyResource` 异步复核，image 无可信 `resource.id` 直接拒绝；index 注入真实 stickers 校验，不复制事实库、不 claim | `gateway-delivery` 7/7：inline 图 0 发送 0 attempt；两图第二图校验失败→`partial`，首图 `sent`、第二图 `cancelled` |
| F4 轻互动未接 Hub | `WORK_TYPES` 增 `interaction`、归类 proactive、作息门覆盖；runtime-policy 只接受真实拍向本 bot 的 poke（不伪造 message）；interactions `runPlan` 经 `runWork` 进入 Hub 统一动作/作息/槽；index 仅对已采集 poke 处理，reaction 为独立候选 | `stage5-final-fixes` 3/3：休眠→`skipped/sleep` 0 平台调用；Hub 槽被 passive 占用时 0 调用、释放后 sent；全程 0 次 AI 文本 |
| F5 poke planId 永久复用 | planId 改为 `local_poke_<sha20(routeId:ledgerEventId|platformEventId)>`，dedupeKey 同真实事件；同一事件即使冷却过期也不第二次拍回，新事件冷却后可再拍 | 同上：同事件 +61s→`duplicate` 0 新增调用；新事件→`sent`，planId 不同 |
| F6 legacy sticker 回声遗漏 | 三处自消息查询固定聊天 kind 集合 `text/face/image/sticker`，排除 poke/reaction；unknown/无平台消息 ID 仍保守返回 null | 同上：sticker 命中、poke 平台 ID 返回 null、sending sticker 计入未结算、earliest 为有限数字 |

### 修复后证据

以下为等价的项目根目录命令；当时在开发时任务目录执行、`TMPDIR=<own tmp>`，详细命令/退出码/失败修复/偏差见当时的内部自测记录（未随仓库提供）。

- `node --test test/stage5-final-fixes.test.js`：3/3（F4 作息门、F4/F5 真实 Hub 槽与幂等、F6 回声查询）。
- 直接受影响子集 9 个文件 88/88（`stage5-final-fixes`、`runtime-policy`、`gateway-interactions`、`consumer-gateway`、`gateway-correction`、`gateway-delivery`、`delivery`、`persistent-delivery`、`stage3-assembly`）；退出码 0。
- 改动源码与新增测试 `node --check` 均退出 0；未运行 `npm test`/`npm run check`/全量矩阵，修后数字不与历史批次相加。
- 修复前基线 689/689、`npm run check` 0 仍只来自当时的内部终验记录；修复后未重跑全量，因此不能声称全量再次通过。

### 剩余限制

- 真实 QQ/NapCat 的撤回、poke、reaction、图片资源与客户端显示仍未验证；F4 的 Hub 集成代表回归使用 poke，reaction 复用同一 `runPlan` 路径但未单独加 Hub reaction 新例。
- F3 的 public/同 route 活跃判定由真实 SQLite + 真实 StickerLibrary 可见投影驱动，但表情资源来源仍是自测夹具，不是真实 QQ 上传链路。
- 未新增音视频/远程下载/新媒体 provider；binding 控制面权限与普通人格睡眠门保持原样，不因本次修复扩大。

| 文件 | 职责 |
| --- | --- |
| `src/chat/format-text.js`（新） | 本地保护区识别与保守横向空白清理；无 AI、无 Markdown 框架 |
| `src/gateway/expression-plan.js`（新） | 解析可选表达信封、可信 plan/unit 分配、maxUnits 无损合并、媒体资源校验、legacy 投影 |
| `src/engine.js` | 主回复 final 与非 final 成功分支消费计划；system 提示按 `gateway.maxUnits` 注入可选协议；非法计划明确抑制 |
| `src/chat/tools.js` | `send_image` 不再广告/不把裸 URL 写入 images；`send_sticker` 同时登记 `state.media` |
| `src/stickers.js` | `claim()` 成功结果新增 `resource` 可信引用（不新增事实库） |
| `src/config.js` | `gateway.maxUnits` 默认 4，整数 1–8 校验 |
| `src/hub/debug-session.js` | 调试覆盖白名单加入 `gateway.maxUnits` |
| `test/stage5-expression.test.js`（新） | 11 项定向测试：格式化/信封/越权/合并/媒体/Engine/配置/调试 |
| `test/core.test.js`、`test/stage4-generate.test.js` | 受影响断言随 A5 资源边界更新 |

## 接口

### `src/chat/format-text.js`

- `detectProtectedRanges(text)` → `{start,end,type}[]`，类型含 `fenced_code`、`inline_code`、`url`、`email`、`windows_path`、`unc_path`、`posix_path`、`formula`、`quoted_text`、`table`、`structured_json`。
- `formatText(text)` → `{text,ranges,changed}`；`ranges` 按输出文本重新计算。只删除 CJK↔CJK、CJK↔ASCII 字母/数字边界上的空格/制表符；英文词间、数字与单位间、换行、行首尾一律保留；无法判断时保留原样。
- `PROTECTED_TYPES`：保护类型清单。

### `src/gateway/expression-plan.js`

- 常量：`EXPRESSION_PLAN_VERSION=1`、`DEFAULT_MAX_UNITS=4`、`MIN_MAX_UNITS=1`、`MAX_MAX_UNITS=8`、`DEFAULT_PLAN_TTL_MS=300000`、`EXPRESSION_ENVELOPE_PREFIX="[[alice-units]]"`、`UNIT_KINDS=["text","face","image"]`。
- `class ExpressionPlanError extends Error { code }`；代码含 `INVALID_ENVELOPE`、`MAX_UNITS_EXCEEDED`、`UNTRUSTED_MEDIA`、`INVALID_MAX_UNITS`、`INVALID_TTL`、`INVALID_FACE`、`INVALID_TEXT`。
- `maxUnitsFor(config)`：读 `config.gateway.maxUnits`，非法回落 4。
- `parseExpressionEnvelope(text)`：仅当 trim 后以 `[[alice-units]]` 开头才解析；可跟 ```json fence。返回 `{status:"plain",text}`、`{status:"units",units}` 或 `{status:"invalid",reason,detail}`。unit 只允许 `type` + `text`/`faceId`；出现路由、路径、URL、planId/unitId、状态等额外字段即 `UNTRUSTED_FIELDS`（整轮非法，不做局部降级）。
- `buildExpressionPlan({text,faces,images,media,conversationKey,route,access,sourceSnapshot,sourceEventIds,maxUnits,now,ttlMs,inputVersion})`：返回深冻结计划。routeId/bot/audience/access/source/versions/createdAt/expiresAt/planId/unitId 全部由宿主可信上下文生成；模型不能覆盖。`planId` 形如 `plan_<uuid hex>`，`unitId` 为 planId+ordinal+kind 的 sha256 前缀（同 plan 内稳定），并带 `refs` 指向 plan/route/bot/source keys/event ids/inputVersion/accessVersion/expiresAt。
- 单元顺序：信封单元 → 工具加入的 faces → 已登记 media/legacy images。`maxUnits` 超限时先无损合并相邻 text（只在空白/全角/CJK 边界做直接拼接）；仍超则抛 `MAX_UNITS_EXCEEDED`，不静默截断重要末段。
- 媒体：只接受 `data:image/...;base64,`；带 `resource` 的表情资源必须是 `visibility:"public"`，或 `visibility:"route"` 且 `resource.routeId === access.routeId`；其他情况抛 `UNTRUSTED_MEDIA`。无 `resource` 的旧 data URL 以 `inline_compat` 兼容并记 `inline_image_without_resource`；任何 http(s) 图片 URL 直接抛 `UNTRUSTED_MEDIA`。
- `planLegacyReply(plan)` → `{text,faces,images}`，供旧发送器只读兼容。

计划顶层：`version/planId/routeId/botAccountId/conversationKey/route/audience/access/source/versions/createdAt/expiresAt/maxUnits/units/legacy/warnings`。`legacy.text` 在多个 text 单元间用换行连接（旧发送器仍最多两段）；`legacy.faces/images` 按单元顺序投影。

### Engine 消费

- `_runAI` 的系统提示按 `maxUnitsFor(config)` 在 >1 时注入一行可选协议：默认纯文本；只有确实需要 2–N 个有序语义单元时才用 `[[alice-units]]`；只允许 text/face；不得写路由/路径/URL/planId/unitId/状态/回执。
- final 分支和“工具耗尽”非 final 分支在审校/动作结果之后调用 `_expressionPlanFor`；成功时回复字段 `text/faces/images` 取 `plan.legacy`，并新增 `expressionPlan`；`turn.assistantText` 使用最终格式化文本。计划生成失败返回 `{text:"",faces:[],images:[],suppressed:true,reason:"expression_plan_invalid"}`，不把结构 JSON 或未验证媒体交给发送器。
- chatExit 终止表情、本地 local_support 兜底、AI 错误分支仍是旧形态，不带 `expressionPlan`；这些路径的迁移留给后续批次并如实记录。

### 配置与调试

- `gateway.maxUnits`：默认 4，校验为 1–8 的整数；配置缺失/非法时读取路径回落默认，但 `validateConfig` 会拒绝非法写入。
- 调试覆盖白名单新增 `gateway.maxUnits`（整数 1–8），走既有 `effectiveConfig` 路径。

## 测试与证据

以下为等价的项目根目录命令；当时在开发时任务目录执行、`TMPDIR=<own tmp>`，详细命令/退出码/失败修复见当时的内部自测记录（未随仓库提供）。

- `node --test test/stage5-expression.test.js`：11/11 通过，首次 2 项失败后修正测试断言/夹具，再通过。
- `node --test test/core.test.js`：72/72 通过（含更新后的 3 项 send_image/sticker 用例与 1 项格式化期望）。
- `node --test test/stage4-generate.test.js`：10/10 通过。
- `node --test test/chat-exit.test.js`：13/13 通过。
- `node --test test/stickers.test.js test/support-debug.test.js test/core-contracts.test.js`：47/47 通过。
- `node --test test/runtime-policy.test.js test/integration-wiring.test.js`：36/36 通过。
- 7 个改动源码文件的 `node --check` 均退出 0。

这些使用真实 Engine/Store/Hub/工具运行时与假 chat/sticker 服务，不是供应商或 QQ/NapCat 端到端验证。

## 未验证与已知边界

1. 5B 已完成主回复/ChatExit 的逐单元 sent/failed/unknown、取消剩余单元、SQL 账本与 partial history 提交；S5B-CONSUMERS 已把 FollowUp、绑定控制与本机 HTTP 接入同一 gateway，但真实 QQ/NapCat、真实 HTTP 客户端阅读、崩溃恢复与全量验收仍未验证。
2. `storage/delivery.js` 的 `createPlan` 已支持 text/face/image 三种 payload；旧文本类 kind 仍要求 `payload.text`，避免既有调用面断裂。真实 face/image 平台送达未验证。
3. `review` 质量档若替换草稿，替换文本仍会作为该轮最终 `text` 进入计划；多单元信封在审校替换时可能丢失，仅在 cost/默认链验证。
4. 信封前缀是保留哨兵；普通文本若恰好以 `[[alice-units]]` 开头会被当作信封解析，非法则明确抑制。
5. A4 的 capability 声明、拍一拍/reaction 与 `message_sent` 关联/接管已用假平台并通过真实 normalize/ingress/Hub/SQLite/gateway 跨边界测试；真实 QQ/NapCat 的 `message_sent`、`friend_poke`/`group_poke`、`set_msg_emoji_like`、真实撤回与客户端显示仍未验证。A3 的 OneBot `delete_msg` 亦只在假适配器验证。G1（首次绑定未登记 route）已由 FINAL-FIXES 修复为幂等 `ensureRoute` + adapter 调用前脱敏 plan/unit/attempt；F2/F3/F4/F5/F6 的修复与代表回归见上节，真实平台仍未验证。
6. 不支持音视频/任意 URL 下载器/新媒体生成 provider；`send_image` 只做明确拒绝，未接入可信远程资源登记。
