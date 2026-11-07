# 阶段0–1：实施记录

阶段0的备份/基线与阶段1的SQLite账本、Store迁移、平台入站、逐单元送达、备份恢复和运行门已完成代码接线。第7–9节保留各批次当时的历史状态，不代表当前仍未接线；当前验收与限制以第10节及后续review修复记录为准。范围仅阶段0–1，不含阶段2–8或真实账号部署验证。

## 1. 基线与环境

| 项 | 值 |
| --- | --- |
| 基线提交 | `7a1512c3cade44aae77d55cf286748d3c329664f`（短 `7a1512c`） |
| 工作树状态 | 仅 `.harness/` 未跟踪；无已修改的受版本控制文件 |
| 操作系统 | Linux（WSL2，内核 `6.18.33.2-microsoft-standard-WSL2`） |
| Node.js | v22.23.2（内置 SQLite 3.51.3） |
| npm | 10.9.8 |
| 模块形态 | ESM（`package.json` 的 `"type": "module"`） |
| 包声明 | `engines.node = ">=22"`；唯一运行依赖 `ws ^8.18.3` |

基线来自 [AGENTS.md](../AGENTS.md) 描述的仓库状态；规划依据为内部方案 [stage-0-1.md](../.harness/prd/stage-0-1.md) 的 A1 锚点。

## 2. 完整备份

- 归档：`backups/stage0-20261107.tar.gz`（工作区内、不入 git）
- 覆盖范围：备份时刻的完整项目，含 `.git/`、未跟踪的 `.harness/`；源目录内排除 `backups/` 自身以避免递归
- 字节数：829203
- SHA-256：`58dfe500238ce66e0744c55fb67357bcc86975aed54a3448ced56f72fc3dd9d3`
- 创建时间：2026-11-07 22:05:09 +0800
- 归档成员：130 项；已抽查 `./package.json`、`./package-lock.json`、`./src/index.js`、`./.git/HEAD`、`./.git/config` 均在归档内
- 未打开归档内的 `data/`、`napcat/` 等敏感内容；本次基线目录中这两个目录本就不存在

## 3. 命令与退出码

执行时机：备份完成之后、任何源码改动之前。分两轮：PRE0（首次记录）与 PRE1（依赖安装后重跑，用户另行授权仓库根写入范围），两轮之间未改动源码。日志见 [.harness/preflight/](../.harness/preflight/)。

| 命令 | 退出码 | 说明 |
| --- | --- | --- |
| `npm ci --ignore-scripts` | PRE0 未执行；PRE1 为 0 | PRE0 被沙箱写入范围拒绝（声明不含仓库根，原文见 [result.md](../.harness/preflight/result.md) §3）；PRE1 在用户授权仓库根后执行，`added 1 package in 355ms`，仅安装锁定依赖 `ws`，未修改锁文件，日志 `pre1-npm-ci.log` |
| `npm test`（`node --test`） | PRE0 为 1（基线失败）；PRE1 为 0 | PRE0：279 项中通过 276、失败 3、跳过 0，3 个失败套件 `test/adapters.test.js`、`test/reply-flow.test.js`、`test/server.test.js` 均为 `ERR_MODULE_NOT_FOUND: Cannot find package 'ws'`，套件内测试未计入，非代码缺陷；PRE1 依赖就绪后共 320 项：通过 320、失败 0、跳过 0，日志 `pre1-npm-test.log` |
| `npm run check`（`node scripts/check.js`） | PRE0 为 1（基线失败）；PRE1 为 0 | PRE0 输出 `Node.js v22.23.2 可用` 后 `检查失败：依赖未安装，请运行 npm install`，同为依赖缺失所致；PRE1 输出 `依赖 ws 已安装` 与 `项目结构、Node.js 版本和 JavaScript 语法检查通过`，日志 `pre1-npm-check.log` |

结论：PRE0 两项基线命令因依赖未安装而**不通过**，失败原因单一且已知（缺 `ws`）。PRE1 在用户明确授权仓库根写入范围后，按锁文件安装依赖（未改包文件）并重跑，三项命令均退出 0，基线转绿。这属于阶段0前置补全，不代表阶段1已实施。

## 4. SQLite 运行门槛

门槛脚本：[.harness/preflight/sqlite-gate.mjs](../.harness/preflight/sqlite-gate.mjs)，仅使用合成临时库（`.harness/preflight/sqlite-gate/`），未接触真实 `data/`，未安装任何 SQLite 包。

实测结果（Node v22.23.2）：

- `node:sqlite` 导出：`DatabaseSync`、`StatementSync`、`backup`、`constants`、`default`
- 打开：`new DatabaseSync(path)` 成功，可 `exec`/`prepare`/`run`/`get`/`all`
- 事务：`BEGIN` + 插入 + `COMMIT` 后数据可读；`BEGIN` + 插入 + `ROLLBACK` 后数据不存在
- 备份：`backup(db, targetPath)`（Promise，需 `await`）生成 8192 字节备份文件，耗时约 5 ms
- 重开校验：用 `DatabaseSync` 打开备份文件，读回唯一一行 `committed` 数据
- 无需 `--experimental-sqlite`：不加 flag 退出码为 0；加 flag 结果相同。两种方式均只有 `ExperimentalWarning: SQLite is an experimental feature and might change at any time`
- 脚本整体判定 `allOk = true`

最低支持版本：

- 已验证版本：v22.23.2（本机实际运行）
- 官方文档版本表记载「v23.4.0, v22.13.0：SQLite 不再位于 `--experimental-sqlite` 之后，但仍为 experimental」（[Node.js SQLite 文档](https://nodejs.org/api/sqlite.html)，经检索结果转述，未直接抓取页面）。因此**不使用 flag 的合理下限为 v22.13.0**；`node:sqlite` 首次引入版本与 `backup()` 首次可用小版本**未核实**，不在本文断言
- `package.json` 目前仍声明 `">=22"`，低于上述下限。按方案 §8 风险项，若要收紧声明应另行改动包声明；本次未修改
- 未验证 Windows/macOS 的 SQLite 行为

## 5. 未验证项

- Windows / macOS 安装与运行
- NapCat 实际版本与行为
- 真实 QQ 收发、真实账号 E2E
- 服务重启与端口（3210/3001）检查
- 真实部署配置、真实运行数据；未读取任何凭证或账号信息

## 6. 阶段状态

- 阶段0：备份、基线命令记录、SQLite 门槛已完成；PRE1 在用户授权后按锁文件安装依赖 `ws` 并重跑，`npm ci`、`npm test`（320/320）、`npm run check` 均退出 0，基线转绿
- 阶段1：底座/持久服务、SQLite Store和只读遗留导入、平台事实接头、采集与互动分离、真实发送回执、恢复禁发与状态根已接线；基础验收及review修复记录见第10节起。辅助JSON未全迁，真实平台/跨系统部署未验证。

相关维护说明：[docs/MAINTENANCE.md](MAINTENANCE.md)、[docs/ARCHITECTURE.md](ARCHITECTURE.md)。阶段0原始日志与内部证据仅保存在本工作副本的 `.harness/preflight/`，不随源码发布；本页保留可公开的命令与结果摘要。

## 7. 阶段1底座历史快照（20261107-foundation）

| 模块 | 落点 | 已完成 | 定向测试 |
| --- | --- | --- | --- |
| 事件契约与稳定键 | [contracts.js](../src/core/contracts.js)、[keys.js](../src/core/keys.js) | Route/Event、统一Result、route/identity/dedupe键；强去重不受时间修正影响，弱键需epoch+sequence | [core-contracts.test.js](../test/core-contracts.test.js)：14/14，exit 0 |
| SQLite底座 | [sqlite.js](../src/storage/sqlite.js)、[001-initial.js](../src/storage/migrations/001-initial.js) | 主库/UTC年库、幂等迁移、WAL、事务回滚、共享写屏障；目录0700/库0600 | [sqlite-storage.test.js](../test/sqlite-storage.test.js)：8/8，exit 0 |
| OneBot归一化 | [onebot-normalize.js](../src/adapters/onebot-normalize.js) | 消息/撤回安全归一化；过滤协议echo/心跳；无网络或存储副作用 | [onebot-normalize.test.js](../test/onebot-normalize.test.js)：12/12，exit 0 |

本批三个DeepSeek Flash（max）任务同时执行，写入路径互不重叠。合计34项定向测试通过；未重复运行全量基线。主会话核对写入边界、抽检事务/队列测试证据及跨模块契约边界，未改写可用实现。原有 `Store` 仍使用JSON，旧 `onebot.js` 仍保留原筛选行为，不能把纯归一化函数的能力当成线上采集已扩大。本批未读取真实数据、启动服务或执行真实QQ发送。

主库schema版本1含身份/link/route/locator/turn/delivery/offset/outbox/import骨架；年库含events/event_audit。底座批次不含业务接线；后续服务批次见下节。旧JSON尚未迁移，勿手工用新库替换生产JSON。

Git：阶段0提交 `f2ccf00`，独立底座提交 `47bde28`。仓库原无Git身份，自动化提交使用每条命令临时配置的 `Alice Maintenance Bot <alice-maintenance@localhost>`，未改用户或全局Git配置。

## 8. 独立服务历史快照（20261107-services）

| 服务 | 已完成 | 定向测试 |
| --- | --- | --- |
| [LedgerRepository](../src/modules/ledger/repository.js) / [IngressService](../src/hub/ingress.js) | 幂等入账、跨年定位修复、路由授权查询、90天默认窗口与快照游标；采集授权在任何写入之前 | [ledger.test.js](../test/ledger.test.js)：8/8，exit 0 |
| [DeliveryRepository](../src/storage/delivery.js) | 计划/单元/attempt、发送前sending、真实回执、仅取消pending、恢复sending为unknown、审计补写 | [persistent-delivery.test.js](../test/persistent-delivery.test.js)：5/5，exit 0 |
| [备份恢复服务](../src/storage/backup.js) / [备份CLI](../scripts/backup.js) / [恢复CLI](../scripts/restore.js) | 同一写屏障内SQLite backup API快照主库/所有年库与授权资源，manifest/hash/完成标记；新目录恢复，sending转unknown、pending取消并写禁发标记 | [backup-restore.test.js](../test/backup-restore.test.js)：6/6，exit 0 |

三个DeepSeek Flash（max）任务同时完成，19项定向测试通过；累计新模块定向测试53项。主会话核对路径边界、抽检发送恢复证据及服务依赖边界，没有重写已可用代码，也未重跑全量测试。最终统一接线后再运行原有全量检查。

限制与后续：
- 备份CLI必须明确传入`--offline`，由操作人确认应用停机；恢复CLI写入不存在的新目标根目录，不覆盖现有目录。进程内写屏障不是跨进程锁，不保证另一个运行进程仍写入时的一致性。
- 恢复产物的`data/restore-state.json`目前仅写入，现有启动入口尚不消费；**当前阶段不可把恢复目录当成已完成禁发保护的运行实例启动**。后续接线后才承诺默认禁发。
- 配置按秘密字段名脱敏，不承诺识别任意普通文本中人为嵌入的秘密；未迁移旧JSON，未实现阶段2删除/撤权水位。
- locator按水位增量修复，不覆盖外部手工删除已过水位的旧locator；检测冲突会阻断继续登记，不能跳过冲突接入平台。
- 尚未触及真实部署、运行数据、Windows/macOS、NapCat或真实QQ收发。下一批完成Store/遗留导入、平台事实接头与collection/恢复策略，再统一连接Engine/index/follow-up。

## 9. 兼容层历史快照（统一接线前状态）

本节是施工状态，不代表阶段1验收通过。

- 平台接头已返回安全`fact`与`interactionEligible`，未@群、暂停、self/bot、撤回通知不会再一概在适配器中丢弃。29项适配器测试通过，另12项既有归一化测试通过。
- 可选`collection`精确路由校验、采集/互动分离、恢复启动门已实现，26项定向测试通过；未配置collection时不扩大原采集范围。
- Store/旧JSON迁移已完成：SQLite成为历史/记忆主写，新user只关联既有事件，新assistant只关联已sent单元；旧JSON自动只读迁移一次，离线CLI支持幂等导入。11项Store测试与8项SQLite测试通过，另5项既有Store样本通过。辅助JSON未整迁。
- Engine/index/分段发送/follow-up的统一接线尚未完成；旧Engine调用缺sourceEventIds/unitId的用例预期失败，未执行本阶段末全量检查。Store.backup()现在返回完整备份目录，不再返回单个JSON路径，调用方还需适配。
- **此时不能启动应用**：原index尚未消费`interactionEligible`，适配器的新事实回调可能让未@/self/bot进入旧互动链。恢复门也尚未接入真实外发路径。必须完成最终接线后再启动，不能把当前代码当成可部署版本。
- 风险控制/权限/限流触发时，既有传输入站早退仍保留，不承诺受此限制时事实完整采集。仅安全fact可持久化，旧回调attachments中的签名URL不能原样入账。


## 10. 最终运行接线（20261107-final-integration）

本节记录阶段0–1的实际运行接线与验收。它不把阶段2–8（删除/撤权水位、身份合并、复杂表达等）算作已完成。

### 10.1 已接线

- 入站：适配器回调先按 `collection`/旧互动范围登记安全 `fact`，再判断 `interactionEligible`、`canInteractEvent` 和原名单/暂停规则；未@、self/bot、撤回通知只入账并标记 `suppressed`，不进入批处理或 Engine。重复事件按完整 route 去重，不重复生成或发送。
- 历史：批处理合并与补充消息聚合全部 `sourceEventIds`；Engine 新的 user 历史只引用真实入站事件，assistant 历史只引用已 `sent` 的投递单元。生成返回本身不再被当作已发送，非本机路径由真实调用方在收到回执后提交。
- 发送：每段网络发送前懒创建计划并 `begin`（unit=`sending`），`send` 返回的实际 `message_id`/`msg_id` 写入 `recordSent` 后才提交 assistant；`suppressed`/明确失败不算 sent，超时/断线等无法确认的结果记为 `unknown`，不自动换新计划重发。取消只影响 pending 单元。
- 本机聊天：`/api/chat` 走 `LocalChatService`，先登记 local 事实并准备投递单元；仅在 HTTP 响应 `finish` 后提交 `recordSent` 与历史。生成期间客户端断开、响应未写出时不记 sent，未确认单元重启恢复为 unknown，不自动重发。`finish` 是服务端响应写出边界，不承诺客户端实际阅读。暂停/恢复门禁用时不生成、不交付、不写 assistant；重复请求不重复生成。本机交付不代表 QQ 外发。
- 恢复门：`loadRuntimeGate(stateRoot)` 初始 `ready=false`，只有 Store/账本修复与 `delivery.recover()`、审计补写成功后才 `setReady(true)`；`effectiveConfig` 把 `restoredOutboundDisabled || !ready` 与 `policy.paused` 相或。恢复标记存在且 `outboundDisabled=true` 时，即使手动取消暂停也不能外发，必须确认后修改标记并重启。
- 生命周期：`ALICE_STATE_ROOT` 可把配置、SQLite、Store 与辅助 JSON 指向新状态根；`shutdown` 先拉下外发门、停止入口/定时器、完成在途事实并关闭 storage。旧 `data/store.json` 只读导入一次，SQLite 增量不被回写覆盖。

### 10.2 命令与结果

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `npm test`（统一接线完成、边界修复前） | 0 | 423 项，通过 423，失败 0，跳过 0；日志 `.harness/integration/FINAL/test-final.txt` |
| `npm run check` | 0 | Node.js 版本、项目结构、依赖与语法检查通过 |
| `node --test test/integration-wiring.test.js` | 0 | 新增 7 项最小合成接线测试全部通过 |
| 边界修复后的 delivery/reply-flow/server/integration-wiring 定向回归 | 0 | 42/42；日志 `.harness/integration/FIXES/targeted-tests.log`；check exit 0 |
| 主会话小修后的 reply-flow 回归 | 0 | 6/6；unknown 仍保存真实 user，但不写未知 assistant，并正常结束 turn；日志 `.harness/integration/parent-reply-flow.log` |

新增接线测试覆盖：暂停时采集/互动分离、同一事件重复只生成一次、同一 id 不同 bot 不串线、未知发送结果不重发、恢复标记禁发、本机入口登记来源且重复不生成、暂停时本机入口不生成不交付。

一次边界review仅修正3处实际问题：无类别发送异常不能推断未执行；本机响应写出前不能记sent；提前退出必须取消剩余pending单元。修复任务仍由DeepSeek Flash（max）完成。主会话仅补齐unknown路径的user提交/turn结束（两处状态判断）及对应断言，不改写可用实现。小修后首次42项回归中1个旧断言未预期空assistant的finalize，补齐断言后仅重跑相关6项，均通过；未重跑完整423项。

### 10.3 未验证与限制

- 仅在 Linux（WSL2）、Node.js v22.23.2 实测；Windows/macOS 的安装、SQLite 备份和恢复未验证。
- 未启动真实 Alice、NapCat 或真实 QQ 账号，未执行真实 AI 请求、收发消息、空间发布或评论。
- 辅助 JSON（会话状态、聊天终止、活动、表情、空间、自主发帖、用户理解）仍按原格式存储，未整迁 SQLite；升级前不带完整 route 的 chat-state 条目无法重建 bot/namespace，主动回访以 `missing_route` 跳过，不发送也不伪造用户事件。
- 恢复 CLI 产出新目录；本接线只保证该目录默认禁发，不代替跨进程锁或在线备份一致性承诺。
- 阶段2–8 未实现；`collection` 只授予采集，不扩大互动资格。
- 本机真实SQLite与真实客户端断连的联合场景、响应写出后记账失败，以及取消pending写库失败未做故障注入；当前合成回归不等同真实平台验收。取消写失败可能保留pending，但不建立自动重发路径。
