# 阶段0–1：实施记录

本文件区分已实现服务与运行接线：阶段0已完成，阶段1的契约、SQLite底座、账本、持久送达和备份恢复服务已独立实现，**聊天仍未切换SQLite**。Store迁移、平台接头、恢复禁发门和统一接线继续实施，不宣称阶段1整体已完成。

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
- 阶段1：独立底座与ledger/ingress、delivery、backup服务已实现，尚未接入聊天运行路径。Store迁移、采集与互动分离的运行接头、恢复禁发门与统一发送接线仍待后续批次

相关维护说明：[docs/MAINTENANCE.md](MAINTENANCE.md)、[docs/ARCHITECTURE.md](ARCHITECTURE.md)。阶段0原始日志与内部证据仅保存在本工作副本的 `.harness/preflight/`，不随源码发布；本页保留可公开的命令与结果摘要。

## 7. 阶段1底座批次（20261107-foundation）

| 模块 | 落点 | 已完成 | 定向测试 |
| --- | --- | --- | --- |
| 事件契约与稳定键 | [contracts.js](../src/core/contracts.js)、[keys.js](../src/core/keys.js) | Route/Event、统一Result、route/identity/dedupe键；强去重不受时间修正影响，弱键需epoch+sequence | [core-contracts.test.js](../test/core-contracts.test.js)：14/14，exit 0 |
| SQLite底座 | [sqlite.js](../src/storage/sqlite.js)、[001-initial.js](../src/storage/migrations/001-initial.js) | 主库/UTC年库、幂等迁移、WAL、事务回滚、共享写屏障；目录0700/库0600 | [sqlite-storage.test.js](../test/sqlite-storage.test.js)：8/8，exit 0 |
| OneBot归一化 | [onebot-normalize.js](../src/adapters/onebot-normalize.js) | 消息/撤回安全归一化；过滤协议echo/心跳；无网络或存储副作用 | [onebot-normalize.test.js](../test/onebot-normalize.test.js)：12/12，exit 0 |

本批三个DeepSeek Flash（max）任务同时执行，写入路径互不重叠。合计34项定向测试通过；未重复运行全量基线。主会话核对写入边界、抽检事务/队列测试证据及跨模块契约边界，未改写可用实现。原有 `Store` 仍使用JSON，旧 `onebot.js` 仍保留原筛选行为，不能把纯归一化函数的能力当成线上采集已扩大。本批未读取真实数据、启动服务或执行真实QQ发送。

主库schema版本1含身份/link/route/locator/turn/delivery/offset/outbox/import骨架；年库含events/event_audit。底座批次不含业务接线；后续服务批次见下节。旧JSON尚未迁移，勿手工用新库替换生产JSON。

Git：阶段0提交 `f2ccf00`，独立底座提交 `47bde28`。仓库原无Git身份，自动化提交使用每条命令临时配置的 `Alice Maintenance Bot <alice-maintenance@localhost>`，未改用户或全局Git配置。

## 8. 独立服务批次（20261107-services）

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

## 9. 兼容层完成：统一接线前禁止启动

本节是施工状态，不代表阶段1验收通过。

- 平台接头已返回安全`fact`与`interactionEligible`，未@群、暂停、self/bot、撤回通知不会再一概在适配器中丢弃。29项适配器测试通过，另12项既有归一化测试通过。
- 可选`collection`精确路由校验、采集/互动分离、恢复启动门已实现，26项定向测试通过；未配置collection时不扩大原采集范围。
- Store/旧JSON迁移已完成：SQLite成为历史/记忆主写，新user只关联既有事件，新assistant只关联已sent单元；旧JSON自动只读迁移一次，离线CLI支持幂等导入。11项Store测试与8项SQLite测试通过，另5项既有Store样本通过。辅助JSON未整迁。
- Engine/index/分段发送/follow-up的统一接线尚未完成；旧Engine调用缺sourceEventIds/unitId的用例预期失败，未执行本阶段末全量检查。Store.backup()现在返回完整备份目录，不再返回单个JSON路径，调用方还需适配。
- **此时不能启动应用**：原index尚未消费`interactionEligible`，适配器的新事实回调可能让未@/self/bot进入旧互动链。恢复门也尚未接入真实外发路径。必须完成最终接线后再启动，不能把当前代码当成可部署版本。
- 风险控制/权限/限流触发时，既有传输入站早退仍保留，不承诺受此限制时事实完整采集。仅安全fact可持久化，旧回调attachments中的签名URL不能原样入账。

