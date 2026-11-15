# 阶段2：身份、来源权限与证据失效

> 本文是阶段2当批记录，保留当时的实现、验证与限制；后续阶段已改变部分边界。当前框架名为 bot-clotho（内部默认人格仍为 Alice），现行使用与维护见 [README](../README.md) 与 [维护指南](MAINTENANCE.md)。文中提到的开发时内部日志/自测记录未随仓库提供；涉及许可与 push 的表述均为当时状态。

## 当前状态

阶段2已完成真实读链接线：003身份、004来源、005名单迁移已注册；启动重放未完成投影，旧配置只导入一次，撤回先于正文，好友申请与私聊绑定进入受控入口，恢复缺最新独立撤权日志时普通读与外发同时关闭。Engine 的历史、长期记忆、回忆搜索、本机命令、聊天退出、短期上下文和画像注入全部经 Hub 可信 AccessContext 与来源门过滤；模型复述不再获得独立证据。会话短期状态、跨场景画像和用户理解每日/周画像现在按 `derived_sources` 登记来源并参与生成前快照；投影 hook 会真实清理授权原文、派生文件与资源引用，而不只是清缓存。

本阶段代码、必要合成回归与一次边界审查已完成；全量检查发现的失败已定向修复（完整记录见末节，修复后未重跑全量）。真实平台与部署仍未验收，未启动应用、调用真实AI/QQ或推送远端。

## 改动前基线与备份

- 底层基线提交：`b06e500bc1f76ce34d783f7010dbaf2ce27d3b8b`；运行接线基于 `254e3d55c1db958df816b7742f3e5b68dc23a113`。
- 改动前完整项目归档：`backups/stage2-20261108-b06e500.tar.gz`，1,644,187字节，497个成员；包含当时的Git、本地工作记录和已安装依赖，仅排除递归备份目录。
- SHA256：`76d55f7c8098ebb2f9277305b4ed6e594d607eb48f024058382e19a76e00eaee`。
- 归档是开发前整项目备份，不等同运行中SQLite一致快照。不得在产生新SQLite增量后简单覆盖旧代码/旧库回退；账号凭据另行管理，备份不提交Git。

## 本层范围与顺序

| 能力 | 状态 | 证据入口 |
| --- | --- | --- |
| 003/004/005迁移注册 | 已注册 version 3/4/5，旧库 version 2 幂等升级 | `src/storage/sqlite.js` 的 `MIGRATIONS` |
| 单存储/写屏障 | 主 Store、身份、来源、名单、投递共用 `SqliteStorage` | `src/index.js` 启动段 |
| 治理 Hub | 可信 AccessContext、名单/身份解析、route 阻断、快照、投影与取消钩子 | `src/hub/governance.js` |
| 旧配置只导一次 | `legacy-identity-links-v1`、`legacy-lists-v1`，显式新开关优先，不再每启动重开 | `GovernanceHub.importLegacy` |
| 撤回/删除 | 可信 notice 先于正文；墓碑/删除/撤权先写独立日志，再逐模块投影，失败阻断 route | `handleRecallNotice`、`invalidateSources`、`projectOperation` |
| 发送/队列取消 | `delivery_units` 仅取消 pending，保留 sent/sending/unknown；内存队列 abort 未执行项 | `cancelPendingForRoutes`、`ConversationDeliveryQueue.cancel` |
| 好友申请 | 仅 OneBot；白名单自动同意、黑名单忽略/拒绝、其余待本机管理员；flag 只在内存 | `src/hub/friend-requests.js`、`src/adapters/onebot.js` |
| 私聊绑定 | `/绑定 发起|认领|确认` 在记账/引擎前处理；群聊不识别；库中只有 token 摘要 | `src/hub/binding-commands.js`、003 的 `binding_requests` |
| 本机管理 API | `/api/governance/*` 复用 Bearer + Host/Origin；服务端生成 actor/operationId | `src/server.js` |
| 恢复门 | marker v2 + `--revocations` 最新独立日志；缺失/损坏/投影未完成时读与发均关闭 | `src/hub/restore-state.js`、`restore-governance.js`、`scripts/restore.js` |
| 可信读链 | Hub 构造 AccessContext；历史、记忆、recall、命令、画像先 ACL/来源状态过滤再排序/限量；生成前捕获来源快照（含历史/记忆/派生 artifact 版本），提交与发送只比较该快照，不在检查时刷新基准 | `src/security/read-gate.js`、`src/engine.js`、`src/store.js`、`src/storage/store-repository.js` |
| 模型输入隔离 | 群聊实际 messages 不含私聊历史/记忆；审校请求只含当前用户文本、草稿与数字/布尔风格标记；搜索请求只含 `query/count/ori_question`；表情目录、描述与发送按 public 或当前 route 投影；本机聊天保留 chat 用途 | `src/security/read-gate.js`、`src/engine.js`、`src/stickers.js`、`src/web-search.js`、`src/hub/local-chat.js` |
| 证据与版本 | 远端记忆先写不可注入 `candidate`，证据绑定返回 confirmed 才发布，失败保留 candidate；撤回来源支撑的记忆转 `retracted_pending`，独立有效证据保留；会话/画像派生调用 `updateDerived` 登记真实来源；delivery plan 保存生成前 `input_version/access_version`，复用旧版本计划返回 stale | `src/sources/service.js`、`src/memory.js`、`src/user-understanding.js`、`src/conversation-state.js`、`src/index.js`、`src/storage/delivery.js` |
| 撤回感知 | 感知与账本统一使用 ledger event ID；平台消息 ID 先映射再判断，判断先于撤回投影；实际进入模型输入的历史才记“已看到”，已看到不重抽，其余一次 80% 本地判断，最多 10 分钟，不额外调用模型 | `src/security/perception.js`、`src/engine.js`、`src/index.js` |
| 投影清理 hook | 启动在 Hub 重放前注册 `runtime-reads`，清理 route 缓存、会话/画像派生、用户理解文件、表情资源引用和空间草稿；明确删除同时清授权原文、记忆与投递正文并保留墓碑/去重，撤回与撤权只封闭读/发而不删本人原 route；恢复重放走同一 hook | `src/index.js`、`src/security/derived-cleanup.js`、`src/conversation-state.js`、`src/user-understanding.js`、`src/stickers.js`、`src/qzone.js`、`src/hub/governance.js` |
| 空间名单 | 空间评论循环实际调用 `canInteractUser`，与旧 `blockedUsers/allowedUsers/onlyFriends` 取交集；AI 生成晚到后、实际发送前重新读配置并复查策略/名单及发布来源快照 | `src/qzone-comments.js`、`src/index.js` |

启动顺序固定为：存储/迁移 → 投递恢复 → 身份/来源/名单初始化 → 会话状态/用户理解初始化 → 读链读闸门/感知与 `runtime-reads` 投影 hook → Hub 重放未完成投影 → 旧配置一次性导入 → 刷新阻断 route → 注册投递取消 → `gate.setReady(true)` → 开始收件。投影 hook 必须先于 pending 重放安装，且持有真实清理所需的会话/画像服务；hook 失败会让 route 保持阻断而不是假完成。恢复 marker 为 v1 或 v2 `pending` 时，`isBusinessReadEnabled()` 与 `isOutboundEnabled()` 均为 false；只有 v2 `complete` 且管理员确认 `outboundDisabled=false` 才同时打开。

## 必须保持的边界

- identity相同不等于跨群/跨平台私聊共享；完整route仍区分bot账号。合并身份不绕过原平台ID黑名单。
- 黑白名单独立开关、黑优先；启用空白名单拒绝全部，关闭不清条目；旧非空allowedUsers迁为开启、旧空表迁为关闭，不扩大群/空间范围。
- 撤回先于正文也不能复活来源；后台旧版本结果不得写入可信记忆。绑定/拆分不改写原事件，bot复述不是独立证据。
- 删除/撤回与权限撤销分开：撤销共享/拆分不永久删除原route消息，来源key可为空时由routeIds表达影响面。
- 旧备份恢复必须应用管理员显式指定的当前最新治理日志；缺失时不开放普通读取和外发。不能声称抹除外部离线副本。
- 好友申请 flag 绝不进入库/历史/模型/日志/备份；重启后只能显式重新申请或人工重取，unknown 不自动重试。
- 绑定原始 token 与一次性回复不进入持久投递、历史、错误日志或导出；只保存 SHA-256 摘要。
- 保留阶段1鉴权、暂停、动作授权、真实sent/unknown、unknown不盲重发及恢复禁发门。
- `/forget` 只删当前范围长期记忆，不删账本、入站事件或原文；撤回/取消共享不永久删本人原 route 消息。
- 无来源/损坏来源的旧记忆保守保留在原 scope，不因迁移扩大共享；`intersectAudiences([])` 不得被当作 public 单位元使用。

## 验证与未验证

本次读链修复后，受影响定向套件退出码均为 0；日志为开发时内部证据，未随仓库提供：

- `node --test test/delivery.test.js`：12 项通过。组合信号在 `controller.abort()` 后置为 aborted，待发送队列取消且 0 send；不再断言组合信号与原始 controller 对象同一。
- `node --test test/read-chain.test.js`：7 项通过，含真实删除投影（原文/派生/投递正文清理、墓碑与去重保留、画像/会话派生退出注入）、生成前快照失效后 stale 且不刷新基准、撤回/独立证据、delivery 旧计划 stale、感知已见/一次/过期。
- `node --test test/read-engine.test.js`：2 项通过，用假模型捕获实际 messages，验证群聊输入不含私聊历史/记忆、群 recall 不返回私聊记忆。
- `node --test test/memory.test.js`：9 项通过，含远端证据绑定失败时保持 candidate、不发布 confirmed。
- `node --test test/source-governance.test.js test/conversation-state.test.js test/user-understanding.test.js test/memory.test.js`：44 项通过（其中 user-understanding/conversation-state 也覆盖派生来源过滤与清理）。
- 合并定向套件 `delivery/read-chain/read-engine/conversation-state/user-understanding/memory/source-governance`：66 项通过；`test/core.test.js`：72 项通过。
- 资源收尾：`node --test test/resource-closure.test.js` 4 项通过，覆盖表情 route/public 投影与撤源清理、空间发布草稿落盘/发送前来源复查、空间评论迟到后复查、审校实际请求字段；合并 `resource-closure/stickers/qzone/qzone-comments` 79 项通过；`core` 72 项、`read-engine/integration-wiring/read-chain` 16 项、`autonomy/chat-exit/web-search` 29 项通过。日志为开发时内部证据，未随仓库提供。

主会话在本次修复前已执行一次既有全量检查：`npm test` 483 项中 482 通过、1 项取消信号对象身份断言失败；`npm run check` 通过。失败项已按真实取消传播修正，并在修复后 delivery 12 项及合并定向 66 项中通过；另有 core 72 项通过。修复后未重跑全量，不将这些定向结果冒充新的全量通过。资源/审校/搜索词注入的剩余来源边界已按上述定向测试收尾；真实部署不在本次验证内。

已覆盖：上述真实读链、派生来源台账、删除投影清理、候选证据发布、生成前快照、撤回感知顺序/ID 域，以及底层迁移、旧配置导入、撤回墓碑、投影失败阻断、恢复重放、好友 unknown、binding token 摘要、缺日志读/发双关。

尚未验证：真实 QQ/OneBot/AI、实际部署、Windows/macOS、官方 QQ 好友申请能力；群邀请只保证不自动同意。空间评论仍只处理自己说说和明确 @ 链接，不做真实平台联调。

## 未覆盖边界

- 群邀请自动处理、官方 QQ 好友申请、Web 管理界面不在本层范围。
- 派生清理覆盖会话短期状态/跨场景画像、用户理解每日/周画像、路由缓存与记忆状态，并扩展至表情资源引用和空间发布草稿。表情目录、描述与发送只取管理员公开或当前 route 且来源 active 的条目，旧无来源条目在 access 下保守隐藏；删除来源按 `sourceKeys` 移除对应条目/文件。空间发布草稿保存 `sourceKeys/routeId`，写入前和实际发送前各复查原来源/身份/权限版本，失败不发送；空间评论的 AI 迟到结果在发送前重新读配置并复查策略/名单。审校与搜索不建立 `derived_sources` 逐项台账：审校请求只含 `current_user/draft_reply/style_flags`，搜索请求只含 `query/count/need_content/ori_question`，测试用假请求捕获实际字段。供应商侧副本与外部离线备份不在可删除范围。
- 真实平台的消息撤回通知格式、QQ 好友申请能力、Windows/macOS 启动与部署仍需实机验收。
