# Clotho 02-Learning 实现说明（T02）

本文件记录附件 `02-Learning` 在现有 bot-clotho 代码树中的实现边界、注意筛选、有限旁听窗口、学习领取、模型输出契约、预算/epoch/来源复核与验收结果。

- 任务：T02｜锚点：A02｜角色：implementer
- 目标路径：`/home/kerze/bot/qqbot_kerzeftu`
- 本次实现学习注意服务、内存旁听窗口、学习管线仓库、入站钩子与提交桥；不替换现有 gateway/Store/MemoryStore，不启动新学习存储权威。
- 未触碰真实账号、`data/`、`napcat/`、`.env`、凭据、付费服务、网络、生产实例；未启动服务；未运行全量测试或 `npm` 脚本。

## 1. 交付文件与边界

新增/修改：

- `src/learning/attention-service.js`：注意服务 `AttentionService`、输出契约（`TURN_MARKER`）、`splitTurnOutput`、`validateProposal`、`guardLearningReply`、预算/epoch/来源/权限复核与一次生成一次拆分。
- `src/learning/passive-window.js`：本地邀请/确认识别、配置夹取、按 `[personaId, routeId, topicRef]` 分桶的有限旁听窗口 `PassiveWindowManager`。
- `src/learning/repository.js`：复用迁移 009 的 `learning_*` 表，提供输入登记去重、原子领取、作业/文档、epoch 与水位读写。
- `src/hub/ingress.js`：仅增加 `onAccepted` / `onHookError` 观察钩子；钩子失败不回滚入账、不改变 ingress 返回。
- `src/hub/learning-commit.js`：已发送文本单元追踪 `LearningDeliveryTracker`、学习提交确认 `confirmLearningProposals` / `LearningCommitBridge`（承诺必须绑定真实 sent 单元）。
- `test/clotho-02-learning.test.js`：定向测试（临时 SQLite + 合成数据 + 假生成器）。
- `docs/CLOTHO-02-LEARNING.md`：本说明。
- `.harness/runs/clotho-development-v1.0/T02/{self-test.md,handoff.md,finished.json}`：执行回执。

未修改：`src/memory-store/*`、`src/store.js`、`src/gateway/*`、`src/hub/budget.js`（仅按现有接口调用）、迁移文件、`src/sources/*`、`src/security/*`。

## 2. 模型输出契约

一次生成只返回一个信封，第一行必须是 `[[clotho-turn-v1]]`，第二行起为 JSON：

```json
{"reply":"自然回复","proposals":[{"action":"add|revise|withdraw","type":"proposition|preference|boundary|person|relationship|promise","field":"可写字段名","target":"已有记忆 ID","expectedRev":1,"value":"内容","quote":"来源原文逐字摘录","sources":["s1"],"targets":["user-a"],"confidence":0.7,"importance":7}]}
```

- `splitTurnOutput`：最多保留 2 个候选；信封损坏返回 `invalid_envelope` 且不产生回复；无标记返回 `missing_marker` 且不发送内部字段；候选过多保留前 2 个并记录 `too_many_proposals`。回复文本与候选拆分一次完成，坏候选不毁掉有效回复。
- `validateProposal`（`sources` 为本轮成员列表，编号 `s1..sN`；`sourceKeys` 仅兼容回退）：
  - `action` 必填且为 `add/revise/withdraw`；`type` 缺省 `proposition`。
  - `sources` 必须非空且只引用本轮 `sN`；只读上下文 `cN` 不能作为新来源。
  - `add/revise` 必须给出 `field`（字母/数字/`_ . -`，≤64）；若宿主传入 `allowedFields` 还必须在白名单内；`value` 可为非空字符串或对象/数组（字符串做空白归一）；超长拒绝。
  - `revise/withdraw` 必须给出 `target` 与 `expectedRev`（正整数）。
  - 可选 `quote` 必须是所引来源正文的逐字子串（空白归一后）；`scopeKey` 若提供必须匹配窗口；`targets`/`owner`/`speaker` 必须在 `allowedTargets` 内。
  - `type=promise` 必须带 `evidence.deliveryId` 且该 ID 在 `deliveredEvidence` 中（已真实发送的文本单元），否则 `promise_not_delivered`。
  - 归一候选含 `{action,type,key,field,target,expectedRev,value,content,quote,targets,sources,sourceRefs,sourceKeys,sourceVersions,confidence,importance,evidence}`；`sourceRefs` 为 `{id,sourceKey,sourceVersion}`。
- `guardLearningReply`：回复声称“记住了”但实际应用数为 0 时替换为 `UNVERIFIED_LEARNING_REPLY`，避免未写入却宣称记住。
- `applyProposal` 是注入钩子（默认取 repository 同名方法）；宿主需把 `add/revise/withdraw` + 字段白名单映射到自己的权威写入（例如 MemoryStore 的 create/revise 与项级失效），本任务不直接写第二套记忆权威。

## 3. 注意与旁听窗口

### 3.1 本地明确指令优先

- `observe(entry)` 先判 `memory.enabled`（关闭只返回 `ledger_only`）。
- 明确的本地记忆指令（`isLocalDirectiveEntry`）绕过 `autoExtract` 与旁听资格，直接构造 `purpose=local_directive` 的单成员切片并走一次生成/拆分。
- 普通消息需要 `memory.autoExtract === true`，否则 `ledger_only` 且不进入生成。

### 3.2 有限旁听窗口（`PassiveWindowManager`）

- 默认 `LISTEN_DEFAULTS`：`enabled:false, idleSeconds:45, maxEvents:8, windowSeconds:180`。
- `resolveListenConfig` 夹取：`idleSeconds` 5–300、`maxEvents` 2–32、`windowSeconds` 不小于 `idleSeconds` 且不超过 900。
- 分桶键 = `[personaId, routeId, topicRef]`；默认不开启旁听（`memory.listen.enabled !== true` 时普通消息只入账）。
- 资格识别：邀请（时间/地点/参与邀请文案）被至少一个肯定回复确认后，该桶标记 `invite_affirmed`；仅邀请未确认保持 `pending_qualification`，溢出/超时丢弃。回复关联与重复消息按 `eventId/platformMessageId/replyToKey` 去重。
- 有限窗口：静默 `idleSeconds`、窗口 `windowSeconds` 或条数 `maxEvents` 任一先到即冻结；未获资格桶直接丢弃。冻结生成有序 `slice`（成员+只读上下文引用），`sliceId` 为来源键/版本的哈希，`validUntil = frozenAt + max(windowSeconds, idleSeconds) × 2000ms`（或构造时 `validityMs`）。
- 窗口仅内存状态（重启丢失，未冻结不落盘）；冻结切片交给注意服务登记 `learning_inputs` 后由 SQLite 去重与领取。
- 低重要性：普通旁听切片按本地重要性启发式过滤，低于 `memory.minImportance`（默认 7，范围 1–10）只返回 `ledger_only/below_importance`，不触发生成。

## 4. 仓库、单消费者领取与一次性

### 4.1 仓库（`LearningRepository`，复用迁移 009）

- `registerInput({pipeline,scopeKey,day,sourceKey,sourceVersion,sourceEventId,payload,now})`：`learning_inputs` 唯一键 `(pipeline, scope_key, source_key, source_version)`，重复输入返回 `{inserted:false,id}`，不新建行。
- `claimInputsAndJob({pipeline,scopeKey,inputIds,jobKeyBase,epochs,inputHash,now})`：在 `withWriteBarrier` 的同步事务中校验全部输入仍 `pending` → 全部置 `processing` → 写 `learning_jobs`（`attempt` 自动递增，jobKey=`base:N`）→ 记录 `learning_job_inputs` 文档；任一步失败整事务回滚，保证单消费者。
- 支持 `getEpoch/getEpochs/bumpEpoch`、`getWatermark/setWatermark`、输入状态迁移（`pending/processing/processed/skipped/superseded`）、来源撤回按 `sourceKeys` 标 supersede 与受影响 scope 查询、`claimJob`、`finishJob`、`getDocument/listDocuments/putDocument/deleteDocument/importDocument`、计数等。
- 注意服务写入的文档种类：`learning_job_inputs`、`learning_generation`（原始生成文本与费用/哈希）、`learning_split`、`learning_apply`、`learning_result`、`learning_operation`（逐候选应用幂等）。

### 4.2 注意服务流程（`AttentionService`）

- `observe(entry)`：本地指令直接处理；普通消息进窗口；窗口冻结则处理后返回。`tick(now)` 推进冻结并处理；`retryPending({scopeKey,limit})` 只对预算不足/未发送而释放的 pending 输入按原 slice 重新领取（切片过期标 skipped、片段不完整标 superseded），不重复生成；`resume(jobKey)` 只对 `started` 作业重放拆分/应用，无已保存生成结果时标 `unknown` 且不重发请求。
- 切片处理顺序：重要性/过期检查 → 每成员 `registerInput`（重复输入不会重复生成）→ 单个原子领取 → 请求前复核 → 预算预占/提交 → 单次 `generate` → 保存生成原文与拆分结果 → 应用前复核 → 逐候选 `applyProposal` → 写结果与作业终态。
- 请求前与请求后/应用前均执行 `#staleReason` 复核：
  - epoch 变化（相对领取时记录的 `job.epochs[scopeKey]`）返回 `stale/epoch_changed`，输入标 `superseded`，作业 skipped，不再请求/应用。
  - 切片过期 `skipped/slice_expired`。
  - 来源快照经 `readGate.snapshotIsCurrent` 或 `sources.isCurrent` 复核失败 → `skipped/source_not_current`；无快照时不伪造来源检查。
  - `authorize` 返回拒绝 → `skipped/permission_denied`。
- 预算：可选 `budget` 采用现有 `BudgetService` 接口（`reserve`/`markSubmitted`/`settle`），requestId 为 `learning:<jobKey>`；预算不足返回 `deferred/budget_insufficient`（code 如 `BUDGET_EXCEEDED`），释放输入为 pending、作业 skipped（`budget_deferred`），不占 support 储备、不生成，额度恢复后 `retryPending` 只生成一次。
- 未知生成结果：`generate` 抛错或结果 `status=unknown` 时记录 `unknown/generation_unknown`、`costMayHaveOccurred=true`，不释放费用为 0（`settle` 不传 `confirmedNotAccepted:true`）、不重试、不重复申请；输入标 skipped，作业 unknown。
- 已生成但拆分/应用失败可用 `resume` 继续；坏候选只拒绝该候选（errors 写入 rejected），有效候选仍应用，回复保留。候选应用幂等：`opId` 由 scope/action/type/key/target/expectedRev/field/content 与已引来源版本哈希，重复应用返回 duplicate 且不再调用写入。
- `generate` 入参：`{marker, system, prompt, jobKey, scopeKey, sliceId, inputIds, localDirective, slice, inputs, maxProposals}`（测试覆盖其中 marker/prompt 等）；期望返回字符串信封，或 `{text, actualMicros, actualTokens, currency, status}`。
- `estimateCost` 返回 `{reservedMicros,reservedTokens,currency}`；未传 budget 时不做预算预占。

## 5. 入站钩子与提交桥

- `IngressService.accept(event)` 保留原有权限与幂等语义：先 `assertEvent`、`canCollect(event)`（false 返回 `not_collected` 且零落盘）、再 `ledger.register(event)`。登记成功后调用 `onAccepted({event, eventId, status})`；钩子抛错只调用 `onHookError(error,event)`，不回滚已入账事实、不改变 `ok({eventId,status})` 返回值。
- `LearningDeliveryTracker`：只接受真实 `sent` 文本单元（`recordUnit`/`recordSentUnits`/`recordDeliveryResult`），`unknown` 不记；重复单元 recorded=false/duplicate=true；同 ID 异文返回 `conflicting_text`；证据 ID 含 `unitId` 与 `platformMessageId`。
- `confirmLearningProposals` / `LearningCommitBridge.confirmProposals`：接收 `sources` 短编号来源（或兼容 `sourceKeys` 回退）、`allowedTargets`、`allowedFields`；承诺额外要求 delivery 证据存在且 `evidence.quote`/`evidence.text` 与真实发送文本匹配；不满足分别拒绝 `promise_not_delivered`/`promise_quote_not_sent` 等。候选上限 `maxProposals` 默认 2，超出仅保留前 N 个并记 `too_many_proposals`。
- `LearningCommitBridge.guardReply` 复用 `guardLearningReply`，防止未落库却回复“记住了”。

## 6. 验收对应

- 明确指令：测试 2（本地指令单次生成、一次拆分、重复输入不重复付费、关闭记忆只入账）。
- 静默旁听有限窗口：测试 4（邀请+确认才合格、三条片段冻结一次、有效窗口、竞争实例不重复生成）、测试 5（配置夹取、重要性门槛）。
- 单消费者领取：测试 4（竞争服务领取失败/已登记不生成）、仓库原子领取；`claimInputsAndJob` 在事务内校验全部 pending。
- epoch 变化：测试 6（请求前变化与生成后应用前变化均陈旧、不生成/不应用、输入 superseded、作业 skipped）。
- 预算不足延后：测试 7（不占 support、释放 pending、恢复后按原 slice 重领一次、单一费用记录）。
- 来源撤回与权限：测试 9（快照失效/权限拒绝不生成；ReadGate 以 eventIds 捕获并复核）。
- 重复输入不重复付费：测试 2、4、7（重复 observe、重复 tick、重复 retryPending 均不增加 generate/apply 次数）。
- 候选/承诺与提交桥：测试 1（信封/坏候选/承诺未发送）、测试 3（坏候选保留有效回复与兜底）、测试 10（ingress 钩子失败不回滚、只接受 sent 文本单元、承诺/引文复核）。
- 测试覆盖与最终结果：`node --test test/clotho-02-learning.test.js` 10/10 通过（exit 0）；所有相关 JS 文件 `node --check` 通过。

## 7. 限制与未验证

- 未接入真实聊天/gateway/模型/MemoryStore 适配器：`applyProposal` 的字段映射与 `add/revise/withdraw` → MemoryStore 持久化由后续集成任务提供；本任务只定义并验证候选归一与钩子边界。
- 未运行 `npm test`、`npm run check`、全量测试、其他任务测试；未执行 git/npm/网络/服务启动/真实账号验证。
- 旁听窗口是内存态，进程重启丢失未冻结窗口；已冻结但未登记片段也不自动恢复。
- 本地邀请/确认/重要性判断为规则启发式，不是行为准确率保证；真实模型输出质量未验证。
- 未做多进程并发/崩溃恢复/真实备份恢复演练；`resume` 不重发未知生成，`retryPending` 不对未知作业补发。
