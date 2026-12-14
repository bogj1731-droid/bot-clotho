# 开发历史索引

bot-clotho 是框架名；默认人格是汐（Alice 可显式选回）。本页把阶段0–8、发布后的维护与 Clotho Development v1.0 的开发记录按顺序串起来，便于区分历史记录与当前使用说明。项目仓库：<https://github.com/kerzeftu/bot-clotho>。

历史页面保留当时的实现、验证数字和限制，不应当作当前全量测试、真实平台验收或上线证明。阶段 0–8 的代码与约定隔离验收已完成；发布后的维护与 Clotho Development v1.0 另记于下。已有隔离浏览器抽样，真实账号、完整生产进程、部署和供应商计费仍未验证。当前能力与限制以 [README](../README.md)、[维护指南](MAINTENANCE.md)、[架构说明](ARCHITECTURE.md) 和代码为准。

## 阶段索引

| 阶段 | 记录 | 当时里程碑 |
| --- | --- | --- |
| 0–1 | [STAGE-0-1.md](STAGE-0-1.md) | 备份/基线、SQLite Store 与迁移、平台入站、逐单元送达、备份恢复与运行门 |
| 2 | [STAGE-2.md](STAGE-2.md) | 身份/来源/名单迁移，Engine 经 Hub AccessContext 的读链，删除投影与恢复门 |
| 3 | [STAGE-3.md](STAGE-3.md) | 统一候选与预算、关系/作息、支持与 debug，四路消费者接入生产链 |
| 4 | [STAGE-4.md](STAGE-4.md) | 授权 history/context、工具与生成环、人格快照、增量记忆/画像、host 能力门面 |
| 4A–4C | [STAGE4-PERSONA-QUALITY.md](STAGE4-PERSONA-QUALITY.md) | 人格 JSON 包、`qualityMode=cost`、独立审校与记忆判断的成本档 |
| 5 | [STAGE-5.md](STAGE-5.md) | 有序表达单元、唯一 gateway 真实送达、错字/撤回纠正、typing/recall/poke/reaction |
| 6 | [STAGE-6.md](STAGE-6.md) | 可信初见与至多一次欢迎、群参与、统一回访；主动能力默认关闭 |
| 7 | [STAGE-7.md](STAGE-7.md) | 空间 Edge、授权资源只读桥、输入媒体、默认关闭的生成媒体 |
| 8 | [STAGE-8.md](STAGE-8.md) | 九视图控制台、配置版本保护、完整备份/恢复与隔离迁移 |

## 发布后的维护里程碑

以 `8900599` 的品牌、许可与综合指南为基线。下表是本地代码及验证检查点，不代表代码已推送、部署或在正式账号上启用。

| 提交 | 改动与当前入口 | 验证及边界 |
| --- | --- | --- |
| `195d9d2` | [Bridge 模块化](BRIDGE-DEVELOPMENT.md)：保留 NapCat，新增 LuckyLilliaBot / Lagrange.OneBot 标准路径、实例管理和人工切换。 | 最终定向样本 4/4，既有 P4 样本 6/6；没有真实后端联调，版本/首装待核验。 |
| `f651d63` | [汐默认人格](XI-PERSONA.md)：保留 Alice 可选、严格兼容旧默认，留存完整设定。 | 初次实施定向集 239 项（223 通过、16 旧跳过）；后续修正受影响集 42/42。未用真实模型对话，也未隔离既有账号上下文。 |
| `9d8f69f` | 删除旧停止入口，真实实现归到 `stop-bot-clotho.ps1`。见[安装与维护窗口](MAINTENANCE.md#当前指南安装与维护窗口)。 | 2 个静态脚本检查通过，未在 Windows 实机执行。 |
| `0fdbc3d` | 统一 `CLOTHO_*` 主名与令牌存储键，旧环境名兼容读取；转发入口移入 `src/compat/`。 | 后端小集 24、回环单例 1、前端 8 分别通过；18 项语法检查通过，未启动正式进程。 |
| `e187514` | [控制台改版](CONSOLE-UI-DESIGN.md)：九页统一，重点改概览、Bridge 和备份；修正记录分页。 | 9 项定向通过；隔离 Chromium 抽样桌面浅色、窄屏深色与 Bridge 启动未就绪。没有连接真实后端或执行恢复。 |
| `b545c26` | Windows 双击入口兼容普通 Node 和 fnm 默认版本，使用同目录 `npm.cmd`，失败时保留窗口。 | 核对 ZIP 完整性与启动脚本 ASCII / CRLF / 无 BOM；没有实机双击验证。 |
| `3fb515d` | 补充[字体维护](CONSOLE-UI-DESIGN.md#字体维护)，没有改变实际字体。 | 仅文档检查。 |
| `5d7e1c1` | [控制台完整重做](CONSOLE-UI-DESIGN.md)：Claude 式暖中性、思源宋体、分组侧栏/抽屉、设置与诊断分节、滚动标题避让。 | 9/9 定向 UI 测试；隔离 Chromium 1280×900 浅色/390×844 深色，Bridge 未就绪、记录翻页失败、抽屉键盘与字体命中；无真实平台、全量或逐页矩阵。 |
| `a4a6c42` | 控制台品牌收口：删除“QQ 陪伴机器人”平台限定副标题；品牌标记改为线轴加线，呼应 Clotho 纺线，也表达多平台消息编织。 | 9/9 定向测试；隔离 Chromium 浅色/深色抽样通过；未接真实平台。 |
| `02d12bb` | [控制台交互重做](CONSOLE-UI-DESIGN.md#交互契约)：按用途组织设置、草稿与服务端版本分离、记录按已应用条件翻页、Bridge 保存与运行分离。 | 定向 10/10；隔离 Chromium 桌面浅色验证冲突重提、翻页失败重试及 Bridge 未就绪，窄屏深色验证抽屉及布局；无真实服务、全量或部署。 |
| `bdaf4b5` | 任务式控制台：从九视图改为运行/会话与对象/机器人/维护四任务根；新增对象目录/上下文、活动详情、有效人格四个只读接口；统一草稿与逐字段冲突选择，活动按已应用条件分页，连接保存与实际启动分离。 | 最终 API 8/8、UI 10/10；隔离 Chromium 1440×900 浅色与 375×812 深色抽样，连接未就绪、对象范围→活动详情返回、409 手动选择及秘密确认通过。保留初轮失败记录；无全量、真实平台、正式实例或部署。 |
| `9b6b16b` | [控制台逐页 A 迁移](CONSOLE-PAGE-INTERACTION-REDESIGN.md)：四个任务根、16 类路由、操作迁移清单与四类连续流程落地。 | UI 14/14；隔离 Chromium 四流程/19 场景在 1440×900 浅色与 375×812 深色通过；CDP 实测回退字体为 SimSun，不是思源宋体。未接真实 API、全量或部署。 |
| `ed46da3` | [Clotho Development v1.0](CLOTHO-DEVELOPMENT-V1-IMPLEMENTATION-PLAN.md)：按附件 00–12 实现 13 个独立模块、文档与定向测试；主库注册迁移 017。 | 新增定向 136/136，15 个受影响既有测试文件 124/124；未重跑全量。部分模块尚未接入默认主流程，`018-evolution.js` 未注册；真实平台/迁移/恢复演练未执行。 |

阶段 8 修复前的全量记录是 818 项、800 通过、2 失败、16 旧跳过；修复后 38 个相关用例和 11 项语法检查通过，之后未重新确认全量结果。

## Clotho Development v1.0

2026-12-14 的 `ed46da3` 按附件 `00–12` 落地 13 个独立实现；每部分有独立文档、定向测试和未验证边界，详见[实施手册](CLOTHO-DEVELOPMENT-V1-IMPLEMENTATION-PLAN.md)：

00 [Identity](CLOTHO-00-IDENTITY.md) · 01 [MemoryStore](CLOTHO-01-MEMORY.md) · 02 [Learning](CLOTHO-02-LEARNING.md) · 03 [Recall](CLOTHO-03-RECALL.md) · 04 [Profiles](CLOTHO-04-PROFILES.md) · 05 [PersonaStudio](CLOTHO-05-PERSONA-STUDIO.md) · 06 [Evolution](CLOTHO-06-EVOLUTION.md) · 07 [BridgeAPI](CLOTHO-07-BRIDGE-API.md) · 08 [BridgeManager](CLOTHO-08-BRIDGE-MANAGER.md) · 09 [Vector](CLOTHO-09-VECTOR.md) · 10 [Qzone](CLOTHO-10-QZONE.md) · 11 [Media](CLOTHO-11-MEDIA.md) · 12 [Cutover](CLOTHO-12-CUTOVER.md)

新增定向测试 136/136 通过；15 个受影响既有测试文件 124/124 通过；未运行全量测试。部分模块尚未全部接入 `src/index.js`、`src/server.js` 或控制台默认流程；`017-memory-v1.js` 已注册到 `src/storage/sqlite.js`，`018-evolution.js` 未注册（EvolutionService 通过幂等建表），身份与画像 schema 由服务构造惰性建表。模块测试通过不等于这些功能已默认启用。

## 相关说明

- [USER-UNDERSTANDING.md](USER-UNDERSTANDING.md)：用户理解画像的行为、边界与配置。
- [HUMANLIKE-CHECKLIST.md](HUMANLIKE-CHECKLIST.md)：拟人化 15 项验收矩阵及其证据。
- [WORKING-AGREEMENTS.md](WORKING-AGREEMENTS.md)：后续开发与文档协作约定。
- [LICENSING.md](LICENSING.md)：当前许可与署名说明。
- [PUBLISHING.md](PUBLISHING.md)：源码发布边界与远端仓库说明。

## 阅读说明

- 历史记录中的测试数字都是当批结果，不跨批相加；某批修复后未重跑全量的，原文会明确写出，本索引不改写这些结论。
- 文中提到的 `self-test.md`、`handoff.md` 等开发时内部记录不随仓库提供；页面保留可公开的命令、结果摘要和限制。
- 历史页面中的版权、许可和项目名按当时语境保留；当前许可与署名以仓库根目录的许可文件为准，历史记录不撤销原 MIT 声明。
