# Clotho Development v2 实施记录

本文记录 `Clotho-Development-v2` 00–12 阶段在本仓库的落地状态。它不是全量验收或生产上线证明；每阶段尾注保留真实完成范围与未完成项，详细设计/验收在对应 `docs/CLOTHO-*.md`。

## 状态总览

基线：`2bf30f5`。12 个阶段均使用独立子代理实现/复审后由主流程核对、测试并提交。默认仍保守：新功能默认关闭，`bridges.controlPlane=legacy`，`backup.httpRestoreEnabled=false`，无真实账号、真实恢复或生产切换。

| 阶段 | 主要落地 | 版本 | 验证摘要 | 仍保留的边界 |
| --- | --- | --- | --- | --- |
| 01-Context | `src/core/context.js` 冻结 ContextSnapshot、`src/compat/context.js` | `5482a6c` | 新测试 21/21；相关核心测试 44+72 通过 | 纯契约；账户/人格式快照需消费方传入 |
| 02-BridgeIngress | `IngressService.acceptStandard`、`IngressRouteDispatcher`、OneBot/QQ 兼容模块 | `7808e40` | 新 13/13、相关 40/40；旧测试 52/54（2 个既有失败） | `reportStandardEvent` 直接路径尚无对应 rich handler；统一由后续 Coordinator 承接 |
| 03-MemoryContext | MemoryService、ContextBuilder/ReadAdapter、019 画像迁移 | `a7eac46` | 新 9/9、目标 76/78（2 个既有 stage4-context 失败）、迁移 63/63 | `/api/memories` 新群/私聊 admin_audit 受众、旧 `store_memories` 迁移待后续切流 |
| 04-Conversation | 单 lane ConversationCoordinator、`Engine.generate` 纯生成入口 | `41d553a` | 新 14/14、必需集 56/56 | `Engine.handle` 兼容旧路径、`LocalChatService` 与旧 `createReplyFlow.processEvent` 为兼容保留 |
| 05-Delivery | Gateway Operation/DeliveryResult、OneBot 平台适配 | `cd006e5` | 父级 38/38 及修复后 12/12；子代理 58/58 | 旧本地聊天消息 ID 规则仍需兼容选项；`binding-commands.js` 残留旧路径 |
| 06-BackgroundLearning | 统一 JobRunner/ApplyService/Observer、AttentionService 接线、020 迁移 | `7644baa` | 父级 34/34、62/62；子代理 25/25、46/46、18/18 | 无生产 authority adapter（passive active 会 fail closed）；冻结前窗口仅内存；Stage3 仅映射 |
| 07-Persona | PersonaRuntime、账户绑定、read-gate/context-builder 人格透传 | `1c3bfa5` | 父级 127/125（2 个既有失败）、人格/身份相关通过；`npm run check` 通过 | Console Studio/绑定 API 留待 11；真实绑定/控制台未测 |
| 08-BridgeManager | 模块发现/生命周期、内置 NapCat/OneBot 模块、controlPlane 开关、账户认领 | `2086d82` | 父级 39/39、config 8/8、10 文件语法通过 | modules 模式下 QQ 官方模块未纳管（尚未在 10 接线）；qzone/autonomy 尚走 facade；MemorySecretStore 重启不保留；切换需重启；真实账号未测 |
| 09-Autonomy | Candidate catalog/gate/service/executor 与五个主动生产者接线 | `6b62c7b` | 新 7/7；11 个受影响文件 126 项 110 通过 0 失败 16 旧跳过 | 无 HTTP 候选视图，真实发送/模型未测；旧 Autonomy 只读，显式 qzone 工具保留 |
| 10-Extensions | 统一 capability/preflight、vector/qzoneSpace 配置、Recall 向量检索、媒体能力门 | `3d0d190` | 合约 8/8；定向 68 项 66 通过 2 个既有 input-media 失败；config 8/8；integration 9/9 | qzoneSpace 未接 09 调度/真实权限；capability 无 HTTP/控制台入口；视频生成未实现；真实嵌入/平台/预算未测 |
| 11-ConsoleRestore | `backup.httpRestoreEnabled` 配置、CutoverService/路由装配；console scope 层与 `/api/console/{memory,profiles,persona,tasks,extensions}` 后端；T14 前端迁移统一 API、只读画像/候选任务面板；`/api/pause` 配置 CAS；`POST /api/console/persona` 发布；T16 `POST /api/console/profiles` 画像写入；T17 人格草稿/素材/审批路由；T18 `PATCH /api/console/extensions` 扩展启停 CAS 映射；T19 前端扩展启停按钮与冲突/错误反馈；T20 画像 ingest/correct/forget 前端写入表单与版本/确认处理；T21 人格草稿最小前端面板（列表/创建/详情素材/单条编辑/确认后批准）；T22 批准草稿的手动发布表单（expectedVersion/可选 expectedDraftRev、确认与失败保留） | `8c6e651` / `b27e953` / `90f6a7d` / `ed89f32` / `4041c37` / `df47ec8` / `a76b070` / `2d8f2d3` / `c57aee0` / `611adbe` / `f472350` / `fe2b526` | 父级 20/20、22/22；T13/T13-R2 新 13/13、既有 38/38、5 文件语法；T14 新 3/3、stage8-ui 14/14、语法通过；暂停 CAS 与 T15 同批 40/40、30/30；T16 新 10/10、同批 34/34；T17 新 8/8、同批 39/39；T18 新 5/5、同批 31/31；T19 父级 17/17（3+14）、app 语法通过；T20 父级 17/17（3+14）、app 语法通过；T21 父级 18/18（4+14）、app 语法通过；T22 父级 18/18（4+14）、app 语法通过 | 完整统一控制台视觉/导航、审批列表/版本/账号/导入等子路由、任务取消、扩展安装/卸载/执行与旧入口退役未做；旧 `/api/memories`、`/api/pause`、内联 `/api/bridges` 保留；无真实浏览器/恢复/切换 |
| 12-Cutover | `createMigrationPreviewProvider` 接入 Cutover、gateway 导入收敛、V2 文档 | `38bc87d` | 定向 3/3、父级 34/34 + 149/149 全阶段新测试；index 语法通过 | 旧入口/模块/路由/启动路径保留；无全量套件；无真实备份/恢复/切换/回滚演练 |

## 配置与默认行为

- `bridges.controlPlane` 默认 `legacy`；`modules` 为显式启用，切换需要重启。
- `backup.httpRestoreEnabled` 默认 `false`；HTTP 恢复仍需维护窗口、独立治理日志和人工启用，`/api/cutover` 不改变此默认。
- 新增扩展能力（vector、qzoneSpace、媒体生成等）默认关闭；不提供远程 provider 或真实凭证。
- 旧 `/api/memories`、`/api/pause`、内联 `/api/bridges`、`src/compat/*` 文件与旧启动路径保留，未进行旧入口退役。

## 已知既有测试失败

- `test/stage4-context.test.js` 的 2 项失败与 8.3K system prompt 超过测试 `contextMaxChars=8000` 的基线问题一致。
- `test/input-media.test.js` 的 2 项失败在基线 `6b62c7b` 上复现，和 T10 修改无新增关联。
- `test/bridge-p2-p3.test.js` 的 2 项 message_id 前缀断言在基线 `7808e40` 上复现。
- 最终未运行全量 `npm test` / `npm run check`，因此这些既有失败不能计入“本批导致”；全量状态仍未确认。

## 下一步边界

所有阶段的具体缺口与未验证项已分别记录在 `docs/CLOTHO-00-IDENTITY.md` 至 `docs/CLOTHO-12-CUTOVER-V2.md`。真实平台、真实模型/账单、Windows 服务、生产数据迁移和旧入口退役仍需后续单独任务与明确验证；不要在未检查当前状态时直接删除旧路由或开启 HTTP 恢复/真实账号。
