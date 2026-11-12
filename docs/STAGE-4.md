# 阶段4：授权上下文与有限字符预算（4A）

## 当前状态（2026-11-13）

本批只完成 4A：从 `Engine` 抽出了真实授权 history/context 的构建与字符预算，并由真实 `Engine.handle` 调用点消费。4B（工具计划/生成重构）、4C（人格包/审校默认）、4D（记忆与 host 适配）尚未实施，不能据本文宣称阶段4完成。

未启动真实服务、真实 QQ 或付费 AI；未跑全量 `npm test` / `npm run check`（按约定留到阶段末各一次）。本批测试使用合成 SQLite、真实 `Store`/`GovernanceHub`/`ReadGate`/`Engine` 链和假模型，只验证请求构造与提交门，不验证供应商或平台端到端。基线为 `7c85b0a`。

## 本批落点

| 文件 | 职责 |
| --- | --- |
| `src/chat/history.js` | 条数上限、授权历史行到消息的映射、群合并批次按源事件从 ledger 重建逐条发言人 |
| `src/chat/context.js` | 唯一字符计数规则、必需/可选材料预算、历史从新到旧装入、工具环内再裁剪 |
| `src/config.js` | `ai.contextMaxChars` 默认 32000，整数范围 8000–128000 |
| `src/engine.js` | `_runAI` 用 `buildContext` 生成实际 messages；每次 chat（含工具环）前 `fitChatMessages`；`_reviewReply` 使用同一上限；`contextRefs` 随 reply/turn 进入既有提交链 |
| `test/stage4-context.test.js` | 7 项定向测试（真实链、零条数上限、群发言者、工具环、超限、撤销、配置范围） |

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

## 计数与裁剪规则

1. 必需材料：系统提示词（静态人格/规则/STYLE_CONTRACT）+ 本轮 `【用户消息】`/`【当前时间】` + 已选工具定义。超限时直接返回 `context_too_long`，不调用模型、不写历史、不改来源账本。
2. 可选材料：用户画像 system 先试放；动态上下文（短期状态/记忆/表情库）最多占剩余预算一半，超出截断并加“动态上下文已截断”；历史从最新往旧逐条装入，遇到第一条放不下即停止，保证不出现空洞。
3. 工具环：每次模型请求前重新计数；先按 `historySpan` 删最旧可选历史，再截断最长的工具结果正文并加“工具结果已截断”。仍超限则返回 `context_too_long`，不把超限请求发给供应商。
4. 计数不引入 tokenizer 依赖，也不把图片 URL 当作字符预算；`historyMessages=0` 不会注入全年账本，`Store` 既有 80 条保留上限仍有效。
5. 审校请求与主请求共用同一上限；审校材料本身超限时跳过审校（`_reviewReply` 返回 `null`），不绕过 4A。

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

## 未验证与待 4B–4D

- 真实 DeepSeek/QQ/OneBot、部署、Windows/macOS 未验证；测试中的模型是假函数。
- 4B：工具计划/选择、生成结果边界、重复预算与 host 适配尚未做；`_runAI` 工具环的接线点在当前 `src/engine.js` 的 `fitChatMessages` 调用与 `for (let round ...)` 循环。
- 4C：人格包切换、审校默认值与行为文档尚未做。
- 4D：增量记忆、日/周画像、host 单次计费与无新材料零调用尚未做。
- Web 设置页没有 `ai.contextMaxChars` 表单，本批只支持配置文件与 API 校验。
- `contextRefs` 只随 reply/turn 在内存中存在，不写入 SQLite；如后续需要审计持久化，应在 4B/4D 明确设计，不能把内存 refs 当已落盘事实。
