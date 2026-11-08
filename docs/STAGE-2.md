# 阶段2：身份、来源权限与证据失效

## 当前状态

阶段2底层三模块已接入真实启动/收件/发送/恢复链：003身份、004来源、005名单迁移已注册；启动重放未完成投影，旧配置只导入一次，撤回先于正文，好友申请与私聊绑定进入受控入口，恢复缺最新独立撤权日志时普通读与外发同时关闭。

**本层完成不等于阶段2完成。** `engine.js`、`memory.js`、`conversation-state.js`、`user-understanding.js`、`stickers.js` 的实际历史/记忆/画像/表情读取尚未接入统一 ACL 与来源门；下一串行任务负责，不能用本文件的“已接线”理解为所有业务读取已受保护。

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

启动顺序固定为：存储/迁移 → 投递恢复 → 身份/来源/名单初始化 → Hub 重放未完成投影 → 旧配置一次性导入 → 刷新阻断 route → 注册投递取消 → `gate.setReady(true)` → 开始收件。恢复 marker 为 v1 或 v2 `pending` 时，`isBusinessReadEnabled()` 与 `isOutboundEnabled()` 均为 false；只有 v2 `complete` 且管理员确认 `outboundDisabled=false` 才同时打开。

## 必须保持的边界

- identity相同不等于跨群/跨平台私聊共享；完整route仍区分bot账号。合并身份不绕过原平台ID黑名单。
- 黑白名单独立开关、黑优先；启用空白名单拒绝全部，关闭不清条目；旧非空allowedUsers迁为开启、旧空表迁为关闭，不扩大群/空间范围。
- 撤回先于正文也不能复活来源；后台旧版本结果不得写入可信记忆。绑定/拆分不改写原事件，bot复述不是独立证据。
- 删除/撤回与权限撤销分开：撤销共享/拆分不永久删除原route消息，来源key可为空时由routeIds表达影响面。
- 旧备份恢复必须应用管理员显式指定的当前最新治理日志；缺失时不开放普通读取和外发。不能声称抹除外部离线副本。
- 好友申请 flag 绝不进入库/历史/模型/日志/备份；重启后只能显式重新申请或人工重取，unknown 不自动重试。
- 绑定原始 token 与一次性回复不进入持久投递、历史、错误日志或导出；只保存 SHA-256 摘要。
- 保留阶段1鉴权、暂停、动作授权、真实sent/unknown、unknown不盲重发及恢复禁发门。

## 验证与未验证

本层执行 10 个定向测试文件，共 110 项通过、0 失败，退出码均为 0：治理运行 7、好友申请 5、恢复治理 2、server 18、运行门 29、备份恢复 6、来源治理 9、OneBot 归一化 14、名单 12、SQLite 存储 8。命令、退出码与证据行见同批 `RUNTIME-RETRY/self-test.md`；本层未运行全量 `npm test`/`npm run check`，留待阶段末实际读链完成后统一执行。

已覆盖：迁移 version 1–5 与幂等、旧身份/名单只导一次、撤回墓碑先于正文、投影失败阻断 route、共享撤销/身份拆分恢复重放、好友 unknown 不重放且暂停 0 动作、binding token 只存摘要、缺日志读/发双关、v1/v2 marker 门语义。

尚未验证：真实 QQ/AI、实际部署、Windows/macOS、官方 QQ 好友申请能力；群邀请只保证不自动同意，未做真实平台联调。

## 后续读链缺口（下一串行任务）

- `engine.js`/`memory.js`/`conversation-state.js`/`user-understanding.js`/`stickers.js` 的实际读取仍直接走旧表/旧 key；必须改用 Hub 的可信身份、`canRead`/AccessContext 与来源版本，并消费 `legacyMemoryKey`/`legacyLinkId` 兼容映射。
- 后台旧 job、派生摘要/缓存/资源清理尚未注册 `registerProjectionHook`；当前恢复只投影身份、名单、记忆状态与投递，未接入的业务清理会保持 `pending` 并阻断 route，不能假完成。
- `qzone-comments` 仅新增 `canInteractUser` 注入点，尚未把统一名单/身份检查接到实际评论循环。
- 群邀请自动处理、官方 QQ 好友申请、Web 管理界面不在本层范围。
