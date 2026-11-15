# 阶段4：对话、人格与记忆处理（4A–4D完成）

> 本文是阶段4当批记录，保留当时的实现、验证与限制；后续阶段已改变部分边界。当前框架名为 bot-clotho（内部默认人格仍为 Alice），现行使用与维护见 [README](../README.md) 与 [维护指南](MAINTENANCE.md)。文中提到的开发时内部日志/自测记录未随仓库提供；涉及许可与 push 的表述均为当时状态。

## 当前状态（2026-11-13）

4A–4C 已完成：4A为真实授权history/context与字符预算，4B为工具/生成环及Hub受检动作计划；4C为人格数据包/每轮不可变快照、Alice兜底和默认cost模式（普通无工具聊天生成1次、额外审校/普通memory judge为0）。`Engine`仍保留实际提交、投递与策略兼容协调。4D-LEARNING 已把增量记忆、日/周画像和相关短期状态接入持久 SQLite 学习管线（材料登记、持久水位/作业、纠正版本、legacy 幂等导入）；4D-HOST 已把现有聊天、联网搜索、抓取、天气四类真实调用接入最小能力门面（`src/extensions/host.js`），统一取消/超时/usage/错误语义，生产路径经原有 scope/budgeted 包装后只做一次预算；天气 usage 明确 N/A，不伪造 token。真实平台未验证；约定的一次阶段末全量已通过；新增边界核对发现的画像定时归属（F1）与周作业持久去重（F2）已由独立新实例定向修复，并通过真实 Stage3Hub+合成 SQLite 的 5 项定向测试，父会话按证据行段核验通过，阶段4代码与约定验收已完成，不代表整站或真实上线已验证。子代理预算6/6，全部原生关闭；预算暂停后用户明确选择“修复结束后收尾”，未追加派发、第二次全量或第二轮review。

4A提交`b78669c`、4B提交`4a1b2e6`；4C定向144/144（10新增、134相关既有）及受影响语法通过，既有assembly18/boundary5的夜间fixture时钟依赖已在测试内修正，未改生产休眠门。4D-LEARNING 定向146/146（14新增、132相关既有）；4D-HOST 定向4/4（新增`test/stage4-host.test.js`）及相关既有54/54，host 已实现。两个实现批次只做了定向自测；随后父会话约定的一次全量为651/651、check退出0，这是下述定向修复前的结果。人格选择/覆盖、默认行为变化及cost不再每轮做模型状态增量的取舍见[人格与质量说明](<STAGE4-PERSONA-QUALITY.md>)。未启动真实服务、真实QQ或付费AI；唯一一次新增边界核对发现的两处画像整理问题已由新实例定向修复（`test/stage4-final-fixes.test.js` 5/5）；修复后只重跑受影响定向，不再次全量检查，也不增加第二轮模型review。以上测试使用合成SQLite、真实业务链及假模型/平台，不是供应商或平台端到端验证。4A基线为`7c85b0a`；下文4A/4B测试数字为各历史批次，不跨批相加。

## 本批落点

| 文件 | 职责 |
| --- | --- |
| `src/chat/history.js` | 条数上限、授权历史行到消息的映射、群合并批次按源事件从 ledger 重建逐条发言人 |
| `src/chat/context.js` | 唯一字符计数规则、必需/可选材料预算、历史从新到旧装入、工具环内再裁剪 |
| `src/config.js` | `ai.contextMaxChars` 默认 32000，整数范围 8000–128000 |
| `src/engine.js` | `_runAI` 用 `buildContext` 生成实际 messages；每次 chat（含工具环）前 `fitChatMessages`；`_reviewReply` 使用同一上限；`contextRefs` 随 reply/turn 进入既有提交链 |
| `test/stage4-context.test.js` | 7 项定向测试（真实链、零条数上限、群发言者、工具环、超限、撤销、配置范围） |

### 4B 落点（本批新增/改动）

| 文件 | 职责 |
| --- | --- |
| `src/chat/tools.js` | 唯一工具定义/参数校验/通道与配置过滤；`createToolRuntime` 执行 web/recall/remember/回复装配/平台计划，只返回有界结果与状态，不写历史、关系分或直接调平台 |
| `src/chat/generate.js` | 有界生成环：每轮 `fitChatMessages` 同一字符上限、AI 调用、工具结果回灌；只返回 `final`/`exhausted`/`context_too_long` 草稿状态 |
| `src/hub/stage3.js` | `executeSideEffectPlan`：仅接受本 Hub 签发的作用域；复查取消/暂停/route/来源/恢复/平台门后执行受限业务调用；scope 暴露 `planSideEffect` |
| `src/engine.js` | `_runAI` 组装 runtime/session 并调用新生成环；`_rememberFromTool` 保持学习门/证据/受众；`_runExternalAction` 保留策略/白名单/冷却并生成计划；`_executeExternalAction` 只跑真实调用与回执判定 |
| `test/stage4-generate.test.js` | 10 项定向测试（工具清单/校验、两轮同限、必需超限零调用、未知工具、remember 门、Hub like 计划、暂停、来源失效、publish unknown 不伪成功） |

### 接口

`src/chat/context.js`：

- `contextMaxChars(config)`：读取 `config.ai.contextMaxChars`；非法/缺失回退 32000。
- `chatRequestChars(messages, tools = [])`：`JSON.stringify({ messages, tools }).length`，主对话与审校、工具环都使用这一个计数。
- `buildContext({ systemPrompt, understanding, dynamicContext, history, historyLimit, userText, timeText, tools, maxChars })`：返回 `{ tooLong, messages, historySpan, historyRows, stats }`。`historyMessages=0` 只表示不按条数截断，仍受 `maxChars` 约束。
- `fitChatMessages({ messages, tools, maxChars, historySpan })`：工具环每次请求前调用；先删最旧的可选历史，再截断最长的 `role:"tool"` 内容，保持 assistant `tool_calls` 与 tool 结果配对。

`src/chat/history.js`：

- `historyLimitFor(config)`、`selectHistoryRows(history, limit)`、`historyMessages(rows)`。
- `loadBatchEvents({ store, access, event })`：按 `event.sourceEventIds` 用 `store.ledger.get(id, { routeIds })` 取回真实事件，routeIds 含当前 access 的 route、sharedRouteIds 与事件 route。
- `projectBatchText({ event, batchEvents, group })`：私聊保留原文本；群聊逐条输出 `[群聊消息｜发言人 <senderId>（回复 <replyToKey>）｜来源事件 <eventId>]`。ledger 不可用或条数不匹配时，明确标“群聊合并消息（N 条，未能逐条投影）”并以事件 fact 的最后发送者/replyTo 回退，缺字段写“未知”，不从模型文本猜人。

`Engine._turnFor` 新增 `contextRefs`（默认 `null`），随 turn 返回；`contextRefs` 字段为：

`routeId`、`accessPurpose`、`identityVersion`、`permissionVersion`、`sourceEventIds`、`sourceSnapshot`、`evidenceSnapshot`、`contextMaxChars`、`requestChars`、`historyLimit`、`historyMessages`、`historyCount`、`toolRounds`、`tooLong`。

`contextRefs.sourceSnapshot` 是构建时用被实际保留的历史、记忆、artifact 与来源事件合并出的快照；提交仍使用既有 `turn.sourceSnapshot` / `_commitAccessCurrent`，不在提交时重取当前版本洗白旧任务。

### 4B 接口

`src/chat/tools.js`：

- `resolveTools({ event, config, scope, stickers, webSearch })`：按通道/配置返回原有工具清单（web、recall、remember、回复装配、贴纸、`like`、`publish_qzone`），不新增供应商或平台能力。
- `validateToolArguments(name, args)`：沿用原有参数规则；未知工具抛 `未知工具：<name>`，非法参数抛最小 `TypeError`。
- `createToolRuntime({ event, config, access, signal, conversationKey, stickers, webSearch, readAllowed, explicitWebSearch, incomingSticker, explicitSticker, limits, execution, sourceSnapshot, hooks })`：返回 `{ run(call), state }`；`state` 含 `toolCalls`、`webCalls`、`recallUsed`、`webUsed`、`stickerSent`、`stickerCatalogLoaded`、`rememberedThisTurn`、`faces`、`images`、`actionResults`、`sourceSnapshot`、`execution`。`recall` 用固定 access；`remember` 交给注入的学习门/证据/受众钩子；`like`/`publish_qzone` 只调用注入的 `planAction`，没有计划入口时返回错误。

`src/chat/generate.js`：

- `createGenerationSession({ messages, historySpan, requestChars })`：保存跨轮 messages，`historySpan` 保留 `{ start, end }` 以便每轮仍能丢弃可选历史。
- `generateReply({ chat, chatOptions, imageUrls, session, tools, maxChars, maxToolCalls, runtime, logWarning, signal })`：每轮 fit → chat → 回灌 tool 结果；返回 `{ status: "final", modelText, requestChars, rounds }`、`{ status: "exhausted", ... }` 或 `{ status: "context_too_long", ... }`；超限的请求不发给模型，工具异常只转成有界 tool 内容。

`src/hub/stage3.js`：

- `scope.planSideEffect(plan, invoke)`：引擎提交外发意图的唯一入口；`plan = { action, params }`，action 仅允许 `like`/`publish_qzone`。
- `Stage3Hub.executeSideEffectPlan(scope, plan, invoke)`：校验作用域确由本 Hub 签发、未关闭/取消，冻结 `params`；执行 `scope.beforeSideEffect()`（原 hooks 与来源/暂停/route/debug 复查）及恢复/平台/通道门后才调用 `invoke`。拒绝抛既有 `Stage3Error` 码；不新建队列、不重试、不把计划接受当真实回执。

`Engine`：

- 保留 `handle`、`commitTurn`、`commitDeliveredTurn`、`beforeDelivery`、`flushMemory`、`_reviewReply`、`_turnFor` 与 `contextRefs`；`_runAI` 只负责组装授权上下文、runtime/session、调用生成环与既有审校/装配。
- `turn.sourceSnapshot` 仍来自构建时快照；`publish_qzone` 的 `verify` 仍用该快照/access 复检。旧 `Engine` 中直接调用 AI/工具的代码已删除，不再保留第二套工具环。

## 4D-LEARNING 落点（本批新增/改动，未提交）

| 文件 | 职责 |
| --- | --- |
| `src/storage/migrations/009-learning.js` | 新增 `learning_epochs`、`learning_watermarks`、`learning_jobs`、`learning_inputs`、`learning_documents`、`learning_imports`；主库迁移，年库 `SELECT 1;` |
| `src/learning/repository.js` | `LearningRepository`：同步 SQLite 读写，复用 `SqliteStorage.withWriteBarrier/transaction`，不新开第二写主 |
| `src/memory.js` | 普通 cost 文本也先纯本地登记材料（`allowModel=false` 不调判定模型）；review 按待处理输入批处理，提交前后复查 epoch/source/access/input；明确 remember 本地保存；`noteCorrection`/`invalidateDerived` 推进持久纠正版本并作废旧输入 |
| `src/user-understanding.js` | 日材料改为 profile pipeline 输入登记；日汇总只消费新且仍有效输入，周汇总只消费窗口内新增/修订日材料；持久 epoch、legacy 幂等导入 |
| `src/conversation-state.js` | 短期状态文档写入 `learning_documents`；旧 JSON 一次性导入后不再主写 |
| `src/engine.js` | `_scheduleMemory` 不再对 cost 普通文本提前返回，仍用 `allowModel` 控制是否调模型；`/reset`、`/forget`、`/profile reset` 接入纠正版本 |
| `src/index.js` | 构造 `LearningRepository`，向 `MemoryManager`/`UserUnderstanding`/`ConversationState` 注入；仅恢复治理完成时允许 legacy 导入 |
| `test/stage4-learning.test.js` | 14 项定向测试（新路径、重启、cost、纠正、撤源、身份版本、日/周、legacy、恢复门） |

## 4D-LEARNING 接口

`src/learning/repository.js`：

- `getEpoch(scopeKey)` / `bumpEpoch(scopeKey, reason)`：持久纠正/重置版本；`getEpochs` 批量读。
- `registerInput({ pipeline, scopeKey, day, sourceKey, sourceVersion, sourceEventId, payload })`：按 `(pipeline, scopeKey, sourceKey, sourceVersion)` 幂等登记；重复不覆盖旧 payload。`pendingInputs({ pipeline, scopeKey, limit, day })`、`pendingDays`、`markInputs`、`markInputsSupersededByScope/Pipeline/Sources`、`affectedScopesBySources`。
- `getJob` / `claimJob` / `finishJob`：作业 started/committed/unknown/skipped；崩溃或请求结果未知时不盲重放同批输入。
- `getDocument` / `putDocument` / `importDocument`：旧 JSON 文档与一次性导入；`countInputs` / `countJobs` 只用于诊断/测试。

`MemoryManager`：

- `afterTurn({ ..., allowModel })`：无论是否允许模型都登记新增有效材料；`allowModel=false` 只登记、不调模型。
- `noteCorrection({ memoryKey, profileScope, reason })`：推进记忆与画像 epoch，作废对应待处理输入。
- `invalidateDerived({ sourceKeys })`：来源撤回/删除后作废相关待处理记忆输入。

`UserUnderstanding`：

- `understandingScopeKey(event, config)`：记忆与画像共用的持久纠正范围。
- `recordTurn` 在 learning 模式登记 `profile` pipeline 输入；`_processDailyLearning` 以 `claimJob` 批次处理，成功后 `markInputs("processed")` 并写水位；失败/未知标记后不重放。
- `invalidateDerived`、`clearUser`、`resetAll` 在 learning 模式提升持久 epoch 并作废旧输入。

`ConversationState`：

- 有 learning 时 `_initUnlocked` 从 `learning_documents` 读文档，`_writeUnlocked` 写文档；`canImport` 为 false 时不因导入复活 legacy 内容。

语义边界：

1. 新增判定按仍有效 source ID+version 与持久已处理/待处理记录判断，不按日期、定时器或重启重算；无新增有效材料时抽取/日/周模型 0 次。
2. 日任务只消费新登记且来源/epoch 仍有效的 profile 输入；周任务只消费窗口内新增或来源修订后仍有效、且已完成的日材料。
3. 用户明确纠正、forget/reset、来源撤回或身份/权限版本变化后，原作业按原 epoch/source/access/input 快照复查；不重抓新版洗白，也不把旧材料重新学回。
4. 普通 cost 文字聊天仍为生成 1 次、额外审校 0 次、普通 memory judge 0 次；明确“记住”仍本地保存。独立记忆抽取/日周汇总只在确有新有效材料时走既有学习门与预算。

## 计数与裁剪规则

1. 必需材料：系统提示词（静态人格/规则/STYLE_CONTRACT）+ 本轮 `【用户消息】`/`【当前时间】` + 已选工具定义。超限时直接返回 `context_too_long`，不调用模型、不写历史、不改来源账本。
2. 可选材料：用户画像 system 先试放；动态上下文（短期状态/记忆/表情库）最多占剩余预算一半，超出截断并加“动态上下文已截断”；历史从最新往旧逐条装入，遇到第一条放不下即停止，保证不出现空洞。
3. 工具环：每次模型请求前重新计数；先按 `historySpan` 删最旧可选历史，再截断最长的工具结果正文并加“工具结果已截断”。仍超限则返回 `context_too_long`，不把超限请求发给供应商。
4. 计数不引入 tokenizer 依赖，也不把图片 URL 当作字符预算；`historyMessages=0` 不会注入全年账本，`Store` 既有 80 条保留上限仍有效。
5. 审校请求与主请求共用同一上限；审校材料本身超限时跳过审校（`_reviewReply` 返回 `null`），不绕过 4A。

## 4D-HOST 落点（本批新增/改动）

| 文件 | 职责 |
| --- | --- |
| `src/extensions/host.js` | 四类能力最小门面：包装原 transport，只统一取消/超时/usage/错误分类与 envelope；不 reserve/settle |
| `src/weather.js` | 接收外部 `signal`；超时/取消映射 `TIMEOUT`/`CANCELLED`，HTTP/缺温度错误文本保持 |
| `src/web-search.js` | `search`/`fetch` 接受单次 `timeoutMs`；优先级调用 > `webSearch.timeoutMs` > 构造默认，保留 1s 下限 |
| `src/index.js` | 构造 `capabilityHost`；`budgetedChat` 包 `capabilityHost.chat`；`budgetedWebSearch` 以 `capabilityHost.webSearch` 为 client；`Autonomy` 注入 `chat`/`weather` |
| `test/stage4-host.test.js` | 4 项定向：单次预算与 usage、取消/超时未结算预占、天气 N/A 与兼容、合成 Cookie 隔离 |

### 4D-HOST 接口

- `createCapabilityHost({ chat, search, fetch, weather, now })` 返回冻结对象 `{ capabilities, chat, search, fetch, weather, invoke, webSearch: { search, fetch } }`。
- `invoke(capability, options)` 返回 `{ capability, ok, value, usage, error, errorClass, errorCode, cancelled, timeoutMs, startedAt, durationMs }`；适配器成功返回原对象/文本，失败抛原 error。
- usage：chat 为 `{ kind: "tokens", tokens }`（未知为 null，不是 0）；search/fetch 为 `{ kind: "per_call", tokens: null }`；weather 为 `{ kind: "not_applicable", tokens: null }`。
- host 不设默认超时，不替换供应商协议/配置/鉴权；`signal`/`timeoutMs` 原样转发，不做 `Promise.race`；未注册能力返回 `CAPABILITY_UNAVAILABLE`，预取消不调用 transport。
- 预算层次：`Stage3Hub` scope 的 `chat`/`webSearch` → `createBudgetedChat`/`createBudgetedWebSearch`（reserve→submitted→settle 一次）→ host → 原 transport；host 自身不 reserve/settle。
- 生产调用点：`src/index.js:670-682`（host 与 budgetedChat）、`src/index.js:967-969`（budgetedWebSearch）、`src/index.js:1697-1706`（Autonomy chat/weather）；Engine/Memory/UserUnderstanding/qzone 等已接收 `budgetedChat`，Stage3Hub 生产代码未改。
- 兼容限制：天气仍按次使用而非 token 计费；search/fetch 仍按原 `budget.prices.webSearch` 每次计价；平台 Cookie 不在 host 通用参数/日志，供应商 Bearer 鉴权保持。

## 授权与提交

- `Engine._runAI` 仍先从 `ReadGate.access({ event, purpose: "chat" })` 取固定 access；无 access 时保持原有 `read_denied` 抑制。
- 历史读取仍走 `store.history(conversationKey, { access, gate })`；`ReadGate.filterHistoryRows` 在解析正文前完成授权过滤，本批没有为了 context 另开未授权查询。
- 构建出的 `sourceSnapshot` 若已不当前，返回 `stale_sources`，不进入模型；`commitTurn`/`commitDeliveredTurn` 继续用 `_commitAccessCurrent(turn.event, turn.access, turn.sourceSnapshot)` 复检权限、身份与来源版本，旧 context 不能提交 assistant 历史。
- 主动作、passive 槽、真实 sent/HTTP finish、`beforeDelivery`、`flushMemory` 接口未改。

## 群消息

`message-batcher` 合并后只保留最后一条的 sender/replyTo 与合并文本。4A 在群聊上按 `sourceEventIds` 从 ledger 逐条取回事件，按原顺序输出发言人、replyTo 与来源事件 ID；两条不同发送者不会被折成同一段独白。投影失败时保留“未能逐条投影”的诚实标记。未新增昵称来源，未改变名单/@/平台能力。

## 验证

- `node --check`：`src/chat/context.js`、`src/chat/history.js`、`src/config.js`、`src/engine.js`、`test/stage4-context.test.js` 均退出 0。
- `node --test test/stage4-context.test.js`：7 项通过、0 失败。覆盖真实 Engine+Hub+Store 链消费 refs、`historyMessages=0` + 14 条长历史仍 ≤8000、群两条不同 sender/replyTo/源 ID、工具结果增长后两次请求都 ≤8000、9000 字必需输入零调用且账本不变、来源撤销后 `turn.stale` 且无 assistant、`ai.contextMaxChars` 默认值与 8000..128000 校验。
- 既有定向：`core`、`reply-flow`、`integration-wiring`、`stage3-conversation`、`stage3-runtime-context`、`stage3-runtime-budget`、`stage3-learning`、`memory`、`conversation-state`、`user-understanding`、`web-search` 共 158 项通过；另单独跑 `read-engine` 2 项通过。`historyMessages` 过滤的 1 项与 core 整文件重叠，不重复计入。
- 初始失败与修正：测试最初把 `permissionVersion` 当成非零值、把来源快照 key 当成 ledger eventId；按实际契约改为整数断言与 `captureSnapshot` key 子集比较。未发生 sandbox/policy 权限拒绝。
- 4B `node --check`：`src/chat/tools.js`、`src/chat/generate.js`、`src/hub/stage3.js`、`src/engine.js`、`test/stage4-generate.test.js` 均退出 0。
- 4B `node --test test/stage4-generate.test.js`：10 项通过、0 失败。覆盖工具清单/参数校验、工具结果增长后两轮均 ≤8000 且正文截断、必需输入超限零调用、未知工具最小错误、`remember` 学习门关闭不写库、真实 `Stage3Hub` like 计划成功一次、暂停阻止旧计划、来源失效由 Hub 复查拒绝、`publish_qzone` unknown 不伪成功不重试。
- 4B 既有定向：`core` 72、`stage4-context` 7、`read-engine` 2、`stage3-conversation` 9、`stage3-learning` 10、`stage3-proactive` 13、`memory`+`web-search` 17，均通过。`stage3-assembly`/`stage3-boundary-fixes` 在本地 00:2x 夜间运行时受既有 `STAGE3_SLEEP` 门影响大量 cancelled；固定白天时钟仅作佐证（boundary 5/5、assembly 前 5 项），不据此宣称整文件通过。
- 4B 初始失败与修正：`stage4-context` 工具环用例发现 `createGenerationSession` 把 `historySpan` 当 number 保存，第二轮回退为 `context_too_long`；改为保留 `{start,end}` 后 7/7 通过。新测试的 `ActionService` 未固定 `now`，候选按真实时间过期、回复被抑制；与 Hub 使用同一固定 `now` 后 10/10 通过。未发生 sandbox/policy 权限拒绝。

- 4D-LEARNING `node --check`：`src/storage/migrations/009-learning.js`、`src/learning/repository.js`、`src/storage/sqlite.js`、`src/memory.js`、`src/user-understanding.js`、`src/conversation-state.js`、`src/engine.js`、`src/index.js` 均退出 0。
- 4D-LEARNING `node --test test/stage4-learning.test.js`：14 项通过、0 失败。覆盖 cost 只登记不调模型、成功水位后重启 0 调用、明确“记住”本地保存、纠正后旧材料跳过、Engine cost 送达路径仍交 `afterTurn`、日汇总只消费新输入、无新材料 tick 0 调用、来源撤回（记忆与画像）、身份权限版本变化、周汇总、画像 reset、legacy 幂等导入且旧 JSON 无新写、恢复治理未完成不导入。
- 4D-LEARNING 相关既有定向：`memory`、`user-understanding`、`conversation-state`、`stage3-learning`、`integration-wiring`、`sqlite-storage`、`store-sqlite`、`backup-restore`、`stage3-runtime-migrations`、`access-lists`、`stage4-persona-quality` 共 116/116（含新增 14）；另 `read-chain`、`source-governance`、`restore-governance`、`stage3-boundary-fixes`、`governance-runtime` 共 30/30。本批合计 146/146。
- 4D-LEARNING 初始失败与修正：`readLegacySnapshot` 返回 `{ raw, parsed }`，两处 manager 曾把整个对象当快照，导致 legacy 导入静默为空；改为取 `parsed` 后通过。来源撤回用例最初未命中 memory payload，补 `sourceKeys` 字段后通过；画像来源撤回还需从待处理输入反查 scope 才能提升 epoch，补 `affectedScopesBySources` 后通过。迁移版本断言从 8 更新到 9，未删除原表/原版本断言。
- 4D-LEARNING 子代理未跑阶段末全量 `npm test`/`npm run check`，未跑真实网络/QQ/付费AI/服务/安装；git由主会话管理。
- 过程偏差：4D-LEARNING 一条拟在任务范围外创建 `conversation-state.json` 的可选 `node -e` 诊断被 access-scope 拒绝；未重试原命令或换工具绕过，但之后仍继续范围内编辑/定向测试，违反“拒绝立即停止全部工作”。主会话发现后暂停；用户随后明确选择按原权限继续阶段4，不扩权、不重试被拒命令，不复用该子代理。自测记录保留拒绝摘录，不能据未重试宣称流程合规。

- 4D-HOST `node --check`：`src/extensions/host.js`、`src/weather.js`、`src/web-search.js`、`src/index.js`、`test/stage4-host.test.js` 均退出 0。
- 4D-HOST `node --test test/stage4-host.test.js`：4 项通过、0 失败。覆盖真实 `Stage3Hub`+host+假 transport 一次 chat/search 各一条 settled 记录与 usage、取消/超时到达 transport 且预算行保持 uncertain 预占、天气 usage=N/A 与真实 `fetchNanjingWeather` HTTP 503 错误兼容、合成平台 Cookie 不进入四能力请求而供应商 Bearer 保持。
- 4D-HOST 相关既有定向：`weather`、`web-search`、`autonomy`、`budget`、`stage3-runtime-budget`、`stage3-assembly` 共 54/54。
- 4D-HOST 初始失败与修正：天气 503 用例最初经 harness 的假天气 transport，`fetchImpl` 未生效导致 `ok=true`；改用注入真实 `fetchNanjingWeather` 的 host 后通过。`web-search.js` 首版参数内重名触发 `Identifier 'timeoutMs' has already been declared`（:168），改名内部变量后 `node --check` 通过。未发生 sandbox/policy 权限拒绝。

## 4D 新增边界定向修复（F1/F2，未提交）

修复前已通过的一次阶段末全量为 651/651、`node --check` 退出 0（历史证据：`final/test.log:3995-4000`、`final/check.log:5-7`）；本节修复后**没有**重跑全量，以下只报告受影响定向结果，历史全量不能代表修复后代码。本轮未改 `src/learning/repository.js`（复用既有 job/document API），未改 Hub/门/预算/平台代码。

### F1：日/周画像在真实 Stage3Hub 定时器与重启后的归属

- `_reconstructDailyOrigin`（`src/user-understanding.js:607`）：日作业内存归属丢失时，只从 `learning.pendingInputs({pipeline:"profile",scopeKey,day})` 读取仍满足当前 epoch、来源仍 current、且带原 `event`/`access` 的输入。所有输入必须共享同一 `routeId`/`identityVersion`/`permissionVersion`/`actor.identityId`（`_accessMark`）；否则记 `DAILY_PROVENANCE_AMBIGUOUS/INCOMPLETE/STALE` 并安全跳过，保留 pending、不调模型，不猜默认 bot/route，也不用定时器当前 route/debug。重建后仍经 Hub `canLearn` 对 fresh access 与来源复查，旧权限不能被洗白。
- `_processDaily`（`src/user-understanding.js:1398`）在内存 origin 缺失时使用上述重建结果，不再调用无 event/route/access 的 `captureWork({type:"summary"})`。
- 日成功在 `markInputs("processed")` 之后、`finishJob("committed")` 之前写 `learning_documents`（kind `profile-provenance`，docKey `<scopeKey>:<day>`）：`_rememberDailyProvenance`（`src/user-understanding.js:1734`）只保存 `{version,pipeline,scopeKey,day,event,access,sourceEventIds,sourceKeys,epochs,at}` 这些最小可核验字段；缺 event/access 记 `DAILY_PROVENANCE_SKIPPED`，不伪造来源。
- 周作业不再在入队时用空归属 `captureWork({type:"understanding"})`；tick 只传材料，`_processWeekly` 用窗口内每份日材料的 provenance 重建 `understanding` origin（`_reconstructWeeklyOrigin`，`src/user-understanding.js:1869`）。任一日 provenance 缺失或归属不一致则记 `WEEKLY_PROVENANCE_MISSING/AMBIGUOUS` 并跳过，不跨受众合并。无 learning 的 legacy JSON 路径保持原行为。
- 生产定时器仍是 `src/index.js:1777` 的独立 60 秒 `start()`，无 ALS；测试用真实 `Stage3Hub` 验证“重启后独立 tick 完成一次日作业”，而不是只测无 stage3 的旧路径。

### F2：周作业持久材料指纹、claim/finish 与未知结果去重

- `_weeklyMaterialKey`（`src/user-understanding.js:1817`）：对 `{pipeline:"profile-weekly",scopeKey,window.startDay,endDay,epochs:{global,user},days:[{day,sources:[{key,version}],profile:sha256({summary,traits})}]}` 做规范序列化后的 SHA-256；只含窗口内真实有效日材料、来源版本与纠正 epoch，不含当前日期、每 tick 随机值或内存表。
- `_processWeeklyUnscoped`（`src/user-understanding.js:2084`）在模型调用前 `claimJob({jobKey,pipeline:"profile-weekly",scopeKey,epochs,inputHash})`（:2119）；发现已有 `started` 作业先 `finishJob("unknown")` 记 `WEEKLY_JOB_UNKNOWN_FINALIZED`，`committed/unknown/skipped` 一律不重放（`WEEKLY_JOB_EXISTS`）。
- 结果落库：模型异常/超时/epoch 已变化 → `unknown`（不写画像）；输出非法、Stage3 提交、来源复查或写入失败 → `skipped`；只有画像 `_mutate` 成功后才 `finishJob("committed")` 并写 `profile:weekly` 水位（:2232）。`unknown` 不是成功，重启后同材料 0 调用。
- 窗口槽位记录 `materialKey/materialAt`（:2207-2213）：同窗口新增或修订有效日材料会得到新指纹，允许在旧 `slot.profile` 上再学一次；晚到的旧作业因 epoch 复查与 `materialAt` 单调检查不能覆盖新结果，记 `WEEKLY_LATE_RESULT_DISCARDED`。旧槽位没有 `materialKey` 时 tick 只做一次不调模型的基线写入（失败记 `WEEKLY_BASELINE_WRITE_FAILED`），避免升级后无新材料重复付费。
- 来源撤回：`invalidateDerived` 清日/周派生并提升 epoch；在途周结果因 epoch 失效落 `unknown`、不写回；被撤来源不会成为“新素材”。

### 定向验证（修复后）

- `node --check src/user-understanding.js`、`node --check test/stage4-final-fixes.test.js` 均退出 0。
- `node --test test/stage4-final-fixes.test.js`：5/5、0 失败（`final-fixes-new.log`）。覆盖：日作业跨重启经真实 Hub 执行一次、重复 tick/重启 0 调用；周作业真实执行一次、重启/重复 0、同窗口新材料才生成新指纹并再学一次；模型异常落 `unknown`、跨重启不重付费且不写画像；周请求在途撤源晚到不写回也不算新材料；同日多份材料归属不一致时安全跳过且 0 模型调用。
- 相关既有：`node --test test/stage4-learning.test.js` 14/14（`learning-after-final.log`）；`node --test test/user-understanding.test.js test/stage3-learning.test.js` 25/25（`regression-after-final.log`）。
- 测试使用真实 SQLite 迁移/`learning_*` 表、真实 `Stage3Hub`/`BudgetService`/`ActionService`/host 链、假 chat 与假 readGate/sources；未启动服务、未联网、未调用付费 AI。
- 初始失败与修正：新测试曾在 `stop()` 之后调用 `tick()`，被 `_stopped` 直接返回，导致“重复 tick 0 调用”证据失真；改为在 `stop()` 前断言。归属歧义用例最初让 `recordTurn` 的 access 与 readGate fresh access 不一致，`canLearn` 在登记前就拒绝，只留下 1 份输入；改为按事件返回对应 access 后才形成两份可登记、归属不同的材料。周作业“不得虚报完成”最初查全表，命中了已 committed 的日作业；改为只查 `pipeline="profile-weekly"`。

## 已知限制与未验证范围

- 真实 DeepSeek/QQ/OneBot、部署、Windows/macOS 未验证；测试中的模型是假函数，`like`/`publishQzone` 是假服务。
- 4C：人格包仅验证了快照/兜底/审校接线的合成路径；真实人格包切换与供应商端到端行为未验证。
- 4D：LEARNING 已完成持久增量记忆/画像、材料登记、水位/作业、纠正版本与 legacy 幂等导入；HOST 已实现并以假 transport、合成 SQLite 验证单次预算/usage、取消/超时未结算预占、天气 N/A 与 Cookie 隔离。真实供应商网络取消/超时、真实 `Autonomy` 发布与真实平台演练未验证；约定一次阶段末全量/检查已通过，F1/F2修复后仅重跑上述受影响定向。学习管线测试使用合成 SQLite 与假模型，重启以重新实例化 manager 模拟，未验证真实进程崩溃点。
- `Stage3Hub.executeSideEffectPlan` 只覆盖既有 `like`/`publish_qzone` 两个动作；未新增表、队列或第二套预算。来源失效、暂停、平台/恢复门以假 readGate/假 `isPlatformReady` 验证，未做真实平台演练；计划接受不等于平台已发送。
- Web 设置页没有 `ai.contextMaxChars` 表单，本批只支持配置文件与 API 校验。
- `contextRefs` 只随 reply/turn 在内存中存在，不写入 SQLite；如后续需要审计持久化，应另行明确设计，不能把内存 refs 当已落盘事实。
- F1/F2 以“重新实例化 manager + 真实 `Stage3Hub` + 合成 SQLite”模拟重启，未验证真实进程在 `claimJob` 之后、`commit` 之前崩溃的具体恢复点；`unknown` 作业不会自动重试，需新材料变化或人工处置。旧周画像无 `materialKey` 时按“当前材料已覆盖”做一次无模型基线迁移；若此后仅发生不改变材料键的状态丢失（例如周画像被单独清空而无新材料/无 epoch 变化），不会自动重建周画像，这是为避免无新材料重复付费而保留的缺口。
