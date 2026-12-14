# Clotho Development v1.0 实施做法

> 这是一份给下一轮主代理/子代理使用的执行手册。它描述如何把 `Clotho-Development-v1.0..zip` 的 00–12 部分落到现有 bot-clotho。2026-12-14 已按本手册完成 13 个独立任务（见 §8）；模块实现与最小定向测试已完成，跨模块运行接线与真实平台验证仍是未测项。

## 1. 输入与目标

- 设计附件：`/home/kerze/.dsh/attachments/v1/files/15/155087246eff9ade8e8c412d498249c8e0bf0f4633d70f8248cfd659ef65d86f/Clotho-Development-v1.0..zip`
- 目标仓库：`/home/kerze/bot/qqbot_kerzeftu`，GitHub 项目为 `https://github.com/kerzeftu/bot-clotho`。
- 范围：附件中的 `00-Identity` 到 `12-Cutover`，共 13 个部分；每个部分单独一个子代理。
- 已确认的验收方式：每个部分实现 + 最小定向测试；不自动追加全量测试或真实平台联调。
- 当前 PRD：`.harness/prd/clotho-development-v1.0.md`
- 当前任务拆分：`.harness/runs/clotho-development-v1.0/tasks.md`

## 2. 启动前必须确认的事情

1. 检查 `list_subagent_models`，确认用户要求的 DeepSeek 路由是否真实暴露。只有工具 schema 同时支持且授权了 provider/model/reasoning_effort，才能传这些参数；否则记录 `actual: unknown`，不得把模型名写进 prompt 冒充切换。
2. 读取并遵守项目根 `AGENTS.md`、`subagent.md`、`structure.md`，并核对当前 Git 工作树基线。不要覆盖现有未提交修改。
3. 确认 `.harness/runs/clotho-development-v1.0/state.json` 中没有 active/paused 冲突；本次模型不可用时保持暂停，不要换成未授权模型偷偷开工。
4. 先创建本 Run 独占锁并一次预留所有待派发任务；同一个任务不得重复派发。
5. 切模型后重新检查当前工具能力、工作目录和附件路径；不要假定模型切换会保留旧路由能力。

## 3. 任务划分

每项只允许写自己的产品目录、专属定向测试、专属文档和自己的 `.harness/runs/.../Txx/` 输出目录。任务详细路径以 `tasks.md` 为准。

| 任务 | 部分 | 主要职责 | 逻辑依赖 |
|---|---|---|---|
| T00 | 00 Identity | 人格、平台账号、绑定、用户/群映射、会话路由 | 无 |
| T01 | 01 MemoryStore | 记忆对象、修订、证据组、派生依赖、边、迁移、统一读写 | T00 |
| T02 | 02 Learning | 注意、旁听窗口、学习领取、预算/epoch、候选提交 | T01 |
| T03 | 03 Recall | 授权回忆、方向关系、时间衰减、无 touch 读取 | T02 |
| T04 | 04 Profiles | 四类画像、纠错、forget、失效、按需重建 | T03 |
| T05 | 05 PersonaStudio | 人格草稿、字段审核、发布、复制、快照 | T00；建议参考 T04 |
| T06 | 06 Evolution | 自我记忆、慢速演化、证据窗口、稳定化提案 | T04/T05 |
| T07 | 07 BridgeAPI | 标准事件、消息段、操作、能力、回执、适配器边界 | T00 |
| T08 | 08 BridgeManager | 模块发现、兼容校验、多实例启停、卸载、管理 API | T07 |
| T09 | 09 Vector | 可选向量库、权限先筛、预算、模型命名空间、降级 | T04 |
| T10 | 10 Qzone | feed/detail/comments/like/publish、游标、去重、未知回执 | T04/T08 |
| T11 | 11 Media | 媒体输入、派生、生成、资源 TTL、聊天/空间投递分离 | T04/T08；空间视频参考 T10 |
| T12 | 12 Cutover | 唯一管理入口、切换、备份、恢复治理、新目录恢复门 | T00–T08；启用时纳入 T09–T11 |

逻辑依赖用于实现时理解上下文，不允许子代理等待另一个子代理的消息或接力修改。派发时应按工具/编排规则决定批次；若规则要求同批发出，则所有任务同批创建，缺失上游能力由下游记录 `partial/open_issues`，不得自行扩大范围。

## 4. 子代理提示词模板

每次提示词第一行使用真实写入范围：

```text
<!-- dsh-access-scope: {"write":["<owned paths>",".harness/runs/clotho-development-v1.0/Txx/"]} -->
```

随后固定包含：

- Brief v1 全文（不改写）；
- 任务编号、锚点、目标；
- 只读输入切片：对应附件 `think.md`/`build.md`、PRD 锚点、现有结构相关文件；
- 写权限与禁止路径；
- 最小测试要求和技术栈；
- 先读 `AGENTS.md` / `subagent.md`，已有文件只能 `edit`；
- 不得反问用户、不得派发、不得读真实数据/凭据；拒绝即停止；
- 结构化 Result Block 格式。

子代理完成后必须返回：

```yaml
task_id: Txx
status: succeeded | partial | failed | blocked
deliverables: []
summary: "不超过150字"
changed_paths: []
blocked_reason: ""
open_issues: []
acceptance_check:
  - item: ""
    passed: true
    evidence: "path#Lx-Ly"
```

## 5. 推荐执行批次

如果当前宿主允许按依赖分波，建议如下；如果编排规则要求同一步派发，则保留任务独立性并让各任务只基于当前代码实现：

- **基础波**：T00、T07。先建立身份和 Bridge 契约边界。
- **记忆波**：T01、T08。分别扩展记忆存储和 Bridge 管理。
- **认知波**：T02、T03、T04、T05。扩展学习、回忆、画像、人格工作室。
- **演化与可选能力波**：T06、T09、T10、T11。
- **收口波**：T12。仅做管理/切换/备份/恢复收口，不重新实现前面模块。

每一波都要先核对上游真实产出、写范围和 Git diff；不因计划依赖而宣称上游已通过。

## 6. 每个部分的最小实现方法

### 00–01：先建立可追溯数据边界

先读现有身份、来源、Store 和 migrations。新增表必须有明确主键、唯一约束、版本字段和迁移；不要把授权塞进稳定 ID。记忆正文、证据定位、派生依赖、旧 ID 映射和操作幂等必须可回查。测试优先覆盖账号/人格隔离、修订、充分证据组、旧 ID 重放和并发版本冲突。

### 02–04：统一读写与授权回忆

学习筛选只消费合法来源版本；旁听片段必须单消费者、有限窗口、预算/epoch/来源复核。回忆先本地查，再按需使用可选能力；读取不能因为 touch 自动提高未来排序。画像按场景单项更新，纠错/撤回/forget 要阻断错误派生和旧材料重学。测试覆盖沉默旁听、重复领取、撤回、跨场景隔离、时间衰减和无授权不返回。

### 05–06：人格版本与慢速变化

人格草稿、审核、发布和复制与运行数据分离；未设定字段不能被模型补全。演化默认关闭，使用独立证据窗口、慢速公式、稳定基准和人工覆盖；同一经历不得在多个账号/窗口重复计数。测试覆盖 409、发布前后版本、复制无绑定/记忆、反向证据、改速不重算历史。

### 07–08：Bridge 只提供标准契约

先定义标准事件、段、能力、操作和结果状态，再把平台协议放进模块。核心只处理路由、授权、账本、Gateway；未知能力不假设支持。模块扫描只读 manifest/头部，不能执行代码；实例启停、账号归属和卸载要互不误伤。测试使用假 Bridge，覆盖两个实例独立、禁用/卸载、重复回执和未知结果不重发。

### 09–11：可选能力必须安全降级

Vector 使用独立派生库和 modelKey namespace，关闭/缺后端/预算不足时回到关键词和关系回忆。Qzone 每个账号/流独立 cursor，post/comment 使用稳定 ID，未知点赞/发布结果不重发。Media 将输入解析、生成、资源保存、聊天发送和空间发布分开结算；视频默认关闭，生成成功不等于已发送/发布。测试只用假 provider、假 Edge 和临时目录，不能发真实网络请求。

### 12：最后收口，不制造第二权威

清点所有管理、备份、恢复、切换入口，选择唯一写入者。备份清单要包含新增权威数据、治理水位、人格/账号/实例非秘密配置和资源引用；凭据只保留引用。恢复必须写入新目标目录，并用独立 revocation journal、连续 seq、最新水位和 operationId 验证；证据不足时读写都保持阻断。测试覆盖缺段、旧日志、重复重放、恢复后默认禁发和回滚不覆盖旧根。

## 7. 文档与 Git 收口

- 每个任务维护一个 `docs/CLOTHO-<编号>-<名称>.md`，记录实现边界、迁移、测试和未测项；不把真实凭据或运行数据写入文档。
- 主代理 MERGE 时逐任务核对：实际 changed_paths、越界、测试退出码、文档行号、状态回执、是否把 unknown 说成 passed。
- 先修复必要问题，再按逻辑相关的小批提交；提交前逐项暂存，禁止 `git add .`，禁止把 `.harness/`、`data/`、`napcat/`、依赖和备份加入提交。
- 推送不是本手册默认动作；若用户另行要求推送，先读 `docs/PUBLISHING.md`，确认远端状态，普通快进推送，不强推。

## 8. 实施结果（2026-12-14）

- 13 个子代理分别完成 T00–T12；每部分均交付对应 `docs/CLOTHO-<编号>-<名称>.md`、最小定向测试和 `.harness/runs/clotho-development-v1.0/Txx/` 回执。
- 13 个新增定向测试文件：`node --test test/clotho-*.test.js` → 136 tests / 136 pass / 0 fail。
- 关联既有测试（备份、恢复、存储迁移、画像、人格、学习、搜索、媒体、服务 API 等 15 个文件）：124 tests / 124 pass / 0 fail。
- 主代理 review 修复两处回归：`src/cutover/backup-authority.js` 现在接受空但存在的撤权日志；`test/stage4-persona-quality.test.js` 的精确快照字段断言补上 `studio`。同时更新迁移编号预期到 017。
- 子代理路由参数已传入 `deepseek-official/deepseek-flash` 与 `max`，但实际后端路由回执未知，不冒称已验证。
- 集成边界：T05/T06/T08/T09/T10/T11/T12 的独立模块、服务和路由已实现并测试，但未全部接入 `src/index.js`、`src/server.js`、控制台主流程；`018-evolution.js` 尚未注册到 `src/storage/sqlite.js` 的 `MIGRATIONS`，当前由 `EvolutionService` 幂等建表。真实 QQ/NapCat、生产数据、全量测试、真实迁移/恢复演练未执行。
