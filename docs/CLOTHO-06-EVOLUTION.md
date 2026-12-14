# CLOTHO 06-Evolution

本模块实现「自我记忆 / 人格数值锚点演化」的本地存储与确定性计算：自然周独立证据、慢速 step、稳定基准回拉、四周稳定化人工提案、人工覆盖，以及自我记忆的确认/纠正/遗忘。**默认关闭自动演化（`enabled=false`），不自动应用提案，不伪造现实经历**；所有服务端写入复用主库 SQLite 与现有 `withWriteBarrier` 事务边界。

> 集成状态：本任务（T06）只新增 `src/evolution/`、`src/persona/trait-service.js` 门面与 `018-evolution.js` 迁移文件，**未修改 `src/index.js`、未新增 HTTP 路由、未把 018 注册进 `src/storage/sqlite.js` 的 `MIGRATIONS`**；服务构造时会调用幂等的 `ensureEvolutionSchema(db)` 自建表。完整接线留待后续集成阶段。

## 1. 默认策略（`src/evolution/policy.js`）

| 配置 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `false` | 关闭时 `settleWindow` 直接跳过，不写窗口/变更 |
| `speed` | `"slow"` | `paused` / `slow` / `normal` |
| `slowStep` / `normalStep` | `0.02` / `0.04` | 每周最大单步幅度 |
| `deadband` | `0.10` | 稳定基准去敏带，带内不触发回拉 |
| `minEvidence` | `3` | 单周至少 3 条有效方向性证据 |
| `minDistinctDates` | `2` | 至少跨 2 个本地自然日 |
| `stabilizeWeeks` | `4` | 连续 4 个合格周才生成稳定化提案 |
| `stabilizeMinOffset` | `0.05` | 第 4 周末投影距稳定基准至少 0.05 |
| `pullFactors` | `interest:0.10 / initiative:0.20 / group_participation:0.20` | 无支持时向稳定基准回拉比例 |

`normalizePolicy` 对类型、范围、非法 `timezone` 抛 `TypeError`，不静默回退。数值统一 `round6`，并夹在 `[0,1]`。

### 维度键规则（`parseTraitKey`）

- 只允许：`initiative`、`group_participation`（兼容别名 `small_group_participation`）、已审核兴趣 `interest:<topicId>`（topicId 为 1–64 个非空白非冒号字符，`requiresReview=true`）。
- 拒绝姓名、身份、核心价值观、隐私、预算、工具、权限、系统、提示词、边界等中英文关键词：`TRAIT_NOT_AUTO`。
- 其他未知键没有数值起点：`UNKNOWN_TRAIT_NO_BASELINE`。

## 2. 数据模型（`src/storage/migrations/018-evolution.js`）

| 表 | 职责 |
| --- | --- |
| `persona_traits` | 每 persona+维度一条：`original`、包值 `package_value`、`stable`、`current`、`baseline_rev`、`paused`、`rev`、`last_window` |
| `persona_evidence` | 方向性证据（`sign` ±1）；唯一键 `(persona_id, trait_key, episode_id)`；`decision` pending/approved/rejected/invalidated；`late` 标记已结算周/暂停期证据 |
| `persona_windows` | 每 persona+维度+自然周一条：`p/n`、`distinct_dates`、`qualifying`、`direction`、`applied_speed`、`step`、`delta_d`、`pull`、`before_value`、`after_evidence`、`next_value`、`stable_before/after`、`evidence_ids_json`、`status` |
| `persona_changes` | 不可变变更账本：`evidence_delta`、`baseline_pull`、`stabilize`、`stabilize_revoke`、`manual_override`、`override_clear`、`override_revoke`、`replay`、`package_adopt`、`package_keep` 等；记录 `before/after_value` 与 rev |
| `persona_stabilization_proposals` | 四周稳定化提案：`window_ids_json`、`weekly_json`、`proposed_stable`、`base_trait_rev`、`status` pending/accepted/rejected/invalidated/superseded；同一维度仅一个 pending |
| `persona_manual_overrides` | 独立人工覆盖值、操作人、原因、`active`、`rev`；与自动投影分列 |
| `persona_self_memory` | `owner=self`、`kind=claim`、`predicate=self_experience`；`confirmation_status` pending/confirmed/rejected/corrected/forgotten；可见性 persona/scene 与作用域 |
| `persona_self_memory_revisions` | 每次变更/确认/纠正/遗忘的修订快照 |

`ensureEvolutionSchema(db)` 幂等执行 `EVOLUTION_MAIN_SQL`；`yearSql` 为空操作占位（本模块不写年库）。

## 3. 计算与状态机（`src/evolution/policy.js`、`week.js`、`evolution-service.js`）

### 时间窗口（`week.js`）

按 IANA 时区（默认 `Asia/Shanghai`，仅服务选项）计算自然周：周一 00:00 本地至下周一 00:00，`weekWindowAt(ms, tz)` 返回 `{windowId:"YYYY-Www", isoYear, week, start, end, localDates[7]}`；`localDateAt` 给出 `YYYY-MM-DD`；`areConsecutiveWindows` 校验相邻周。

### 单周公式

1. 有效证据：`decision=approved && late=0 && scope=persona`，来自 `reviewed_interaction`；调试、受限、未实际送达、场景证据与不安全来源（模型想象、复述、被动响应、限流/断连、草稿）被拒绝或不计入。
2. 去重：同 `(persona, trait, episodeId)` 只计一次；跨账号 `accountId` 的同一事件只合并 `source_refs`，不重复计数。
3. `p`/`n` 为正向/负向计数，`distinctDates` 为去重后的本地自然日数。
4. `qualifying = p+n >= minEvidence && distinctDates >= minDistinctDates`。
5. `direction = sign(p-n)`；`d = qualifying ? step * ((p-n)/(p+n)) : 0`，step 由 `speed` 决定，**结算时固定写入 `applied_speed`**。
6. `y = clamp01(x + d)`；`sameDirectionSupport = qualifying && direction != 0 && y != stable && sign(y-stable) == direction`。
7. `excess = max(0, |y - stable| - deadband)`；`pull = support || excess == 0 ? 0 : sign(y - stable) * pullFactor * excess`；`next = clamp01(y - pull)`。
   - 达标且同向：不触发回拉；无支持或未达标且投影超出 deadband：向稳定基准回拉。
8. 无变化（`delta_d≈0` 且 `pull≈0`）：窗口写 `noop`，**不写 change、不增加 trait rev**，不产生空修订。

### 周结算（`settleWindow`）

- 检查顺序：`enabled=false` 跳过 → trait paused → 速度 paused → 同周幂等（`alreadySettled`）→ 倒序拒绝 `WINDOW_OUT_OF_ORDER` → `expectedRev` CAS `REV_CONFLICT`。
- 记录窗口、按需写 `evidence_delta` / `baseline_pull` change、推进 `current`、`last_window`、`rev`，随后检查稳定化提案。
- 暂停期/已结算周写入的证据标记 `late=1` 且 `counted=false`；解冻后不会被补算。
- **改速或暂停不重算历史**：已结算窗口保存 `applied_speed` 与 `step`，重放/撤销只按原 `applied_speed` 重建。

### 四周稳定化

- 取最近 `stabilizeWeeks`（默认 4）个窗口，须全部 `applied/noop` 且 `qualifying`、方向一致、连续相邻、第 4 周末 `next` 距稳定基准 `>= stabilizeMinOffset`。
- 已有 pending 提案、或同样 `window_ids` 已被拒绝/接受过同一批窗口时不重复生成。
- 提案 `proposed_stable` 为四周 `next_value` 均值；`acceptStabilization` 前重验 `base_trait_rev` 与依据，失效则 `STALE_PROPOSAL` 并置为 invalidated，不自动接受。拒绝仅改提案状态，不动 `stable`。

### 人工覆盖

- `setManualOverride`：值写入独立覆盖表，`current` 自动投影保持不变，`effective = override ?? current`；每次变更写 `manual_override` change，保留原值与历史；同值重复设置不新增修订。
- `clearManualOverride`：仅停用覆盖并写 `override_clear`，`effective` 回到当前投影。

### 撤销、来源失效与重放

- 证据改为 rejected/invalidated：若此前被计入，则从原始记录按 `applied_speed` 重放。`invalidated` 为终态，不能重新确认。
- `revokeBySource`：作废主来源证据，并从其他证据的 `source_refs` 中移除该来源；受影响的维度重放。
- `revokeChange`：窗口派生变更通过窗口 `revoked` + 重放撤销；`stabilize` 通过提案失效/`stabilize_revoke` 重放；`manual_override` 撤销覆盖；`override_clear` 恢复此前仍有效的覆盖值。
- 重放会以新的 `replay` change 与递增 rev 留痕，不删除历史行。

### 包更新

- `previewPackageUpdate` 对比包值与当前 `package_value`，改字段需显式 `adopt` 或 `keep`；未决策仅列 pending，不自动采用。
- `keep`：仅更新 `baseline_rev`/`package_value`，`stable`/`current` 保留并留 `package_keep`。
- `adopt`：`stable` 取新包值，`current = clamp01(newValue + (current - oldStable))`，留 `package_adopt`。未改字段只刷新基准，不新增修订；重复应用不二次偏移。

## 4. 自我记忆（`src/evolution/self-memory.js`）

- 记录：`record({personaId, narrative, eventRefs, sourceRef, sourceVersion, identityId, occurredAt, evidenceType, reviewed, delivered, targetPersonaOnly, visibility, scopeKey, audience, subject, purposes, confirmationStatus, decidedBy, memoryId})`。
- 只存 `sent_message`（实际送达）或经审核的 `reviewed_experience`；调试/受限/未送达材料拒绝；`containsUnverifiedRealWorldClaim` 会以 `UNVERIFIED_REAL_WORLD_CLAIM` 拦截未经审核的现实经历叙述（除非 `evidenceType="reviewed_experience"` 且 `reviewed=true`）。
- 默认 `visibility="scene"` 且必须提供 `scopeKey`（或显式 `targetPersonaOnly`）；场景记忆不会通过默认 persona 查询泄露。
- 状态流转：pending → confirmed/rejected；rejected 不能直接 confirm（需先 correct）；confirmed/rejected/corrected → forgotten（终态不可恢复）；`correct` 修改叙述/时间/引用/受众/用途等并写修订，无实质变化报 `NO_MEMORY_CHANGES`。每次状态变化需 `decidedBy`，CAS 冲突报 `REV_CONFLICT`。
- `query` 默认只返回 confirmed/corrected，支持 `purpose`、`subject`、`scopeKey`；`forgetBySource` 将匹配来源的记忆置为 forgotten 并逐条记修订。

## 5. 导出与接口

- `src/evolution/index.js`：`EvolutionService`（别名 `TraitService`）、`createEvolutionService`、`createTraitService`、`SelfMemoryService`、策略/周工具、`EVOLUTION_MAIN_SQL`/`ensureEvolutionSchema`。
- `src/persona/trait-service.js`：控制台/05 门面转发，读取使用 `current(personaId, packageRev)` 的深冻结快照，变更只在下一轮生效。
- 服务方法：`createTrait`、`getTrait`、`listTraits`、`current`、`setTraitPaused`、`recordEvidence`、`decideEvidence`/`confirmEvidence`/`revokeEvidence`、`revokeBySource`、`settleWindow`、`acceptStabilization`/`rejectStabilization`、`setManualOverride`/`clearManualOverride`、`revokeChange`、`previewPackageUpdate`/`applyPackageUpdate`、`listEvidence`/`listWindows`/`listChanges`/`listProposals`、`getPanel`、`getRuntimeConfig`/`setEnabled`/`setSpeed`。
- 查询面板（`getPanel`）返回 traits（原值、稳定基准、当前投影、人工覆盖）、recentChanges、recentWindows、pendingProposals、pendingEvidence 与 runtime；自我记忆查询由 `SelfMemoryService.query/list` 提供，供后续控制台接入。

## 6. 验证与限制

- 定向测试：`test/clotho-06-evolution.test.js`，14 个 `node:test` 用例，覆盖：策略与公式、默认关闭与守卫、跨账号同事件去重/跨日三次门槛/late、无支持回拉与 noop 不写空修订、改速不重算、四周稳定化拒绝后重提与接受、人工覆盖保留、包更新 adopt/keep、证据守卫、证据撤销重放/按来源撤销、`revokeChange`、自我记忆状态机、可见性/用途过滤/按来源遗忘、SQLite 重开持久化。本次 `node --test` 14 通过 / 0 失败（退出码 0），所有相关文件 `node --check` 退出码 0。
- 未执行全量测试与真实平台/NapCat/模型调用；计数与文案不依赖外部证据，不代表真实模型行为验证。
- 未修改 `src/storage/sqlite.js`（T06 无写权限），018 迁移尚未进入 `MIGRATIONS`；未修改 `src/index.js`、未新增 HTTP 路由、未做 T04/T05 上游接线。服务内 `ensureEvolutionSchema` 自建表仅用于本模块独立使用与测试。
- 默认关闭自动应用；长期记忆/人格稳定化必须由人工确认；不写 `data/`、凭据或账号信息。
