# 开发历史索引

bot-clotho 是框架名；默认人格是汐（Alice 可显式选回）。本页把阶段0–8的开发记录按顺序串起来，便于区分历史记录与当前使用说明。项目仓库：<https://github.com/kerzeftu/bot-clotho>。

历史页面保留当时的实现、验证数字和限制，不应当作当前全量测试、真实平台验收或上线证明。阶段0–8的代码与约定隔离验收已完成；真实账号、完整浏览器/index 进程、部署和供应商计费仍未验证。当前能力与限制以 [README](../README.md)、[维护指南](MAINTENANCE.md)、[架构说明](ARCHITECTURE.md) 和代码为准。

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
