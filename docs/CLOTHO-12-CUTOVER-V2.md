# Clotho 12-Cutover v2 最小接线说明

状态：**部分完成**（12-Cutover 最终集成切片）。本次只完成迁移预览 provider 接线与 gateway 导入收敛，并已用临时根+合成数据做定向验证；旧入口退役、全量测试、真实切换/回滚/备份/恢复均未执行，不视为 12-Cutover 全阶段验收通过。

## 本次实际完成

- `src/index.js`
  - 新增并导出 `createMigrationPreviewProvider(memoryService)`：当 `memoryService.store.previewLegacyMigration` 为函数时返回 `(input = {}) => store.previewLegacyMigration(input)`；接口缺失时返回 `null`，由 `CutoverService` 保持 `MIGRATION_PREVIEW_UNAVAILABLE`，不伪造空预览。
  - `main()` 中把 `CutoverService` 装配位置移到 `memoryService` 初始化之后，复用同一个 `MemoryStore` 的只读旧记忆迁移统计作为 `providers.previewMigration`；`memoryService` 缺少预览接口时不注册该 provider。
  - 保留原有 `backupManager` 可用性判断、构造失败日志、`/api/cutover` 不可用时降级行为；`providers.httpRestoreEnabled` 仍从当前生效配置动态读取 `getConfig()?.backup?.httpRestoreEnabled === true`，缺省/非 `true` 一律按关闭处理（HTTP 恢复默认 false）。
  - 将 `./compat/delivery.js` 导入改为 `./gateway/delivery.js`，将 `./compat/typing.js` 导入改为 `./gateway/typing.js`。已核对两个 compat 文件均为纯 re-export，导出名称与 gateway 实现一致；导入别名和调用点未改。
- `test/cutover-preview-wiring.test.js`（新增）
  - 用 T12 临时 SQLite 根和一条合成 `status="deleted"` 旧记忆行验证：provider 复用真实 `MemoryStore.previewLegacyMigration`，`CutoverService.previewMigration` 返回 `ok:true` 及真实统计（`oldRows=1`、`blocked=1`、`items[0].reason="legacy_deleted"`），且预览前后 `mem_legacy_map`、`mem_objects` 均为 0（只读预览不写入）。
  - 验证缺失预览接口时 fixture 返回 `null`、服务返回 `ok:false` / `MIGRATION_PREVIEW_UNAVAILABLE`。
  - 静态核对 `src/index.js` 已使用 gateway 导入、保留其他 compat 导入、接入 `createMigrationPreviewProvider(memoryService)` 与 `previewMigration: migrationPreview`，且 `memoryService` 声明位于 `CutoverService` 构造之前。
- `docs/CLOTHO-12-CUTOVER-V2.md`（本文件）。

## 保留的旧路径/兼容范围

- `src/compat/delivery.js`、`src/compat/typing.js` 原文件保留，未删除；其他旧入口与 compat 路径保留，包括 `src/compat/conversation.js`、`src/compat/memory.js`、`src/compat/profile.js`、`src/compat/bridge-ingress.js`。
- 旧模块、旧路由、旧启动路径未删除或退役；`/api/cutover` 路由挂载与授权逻辑不在本次改动范围，未改动。
- `memoryService` 仍同时接收 `storage` 与旧 `store` 参数；`CutoverService` 仍由 `backupManager` 条件装配，备份调度/恢复治理实现未改。
- 未修改 `data/`、`public/`、配置模板、README/AGENTS、许可文件或其他 `.harness` 任务目录。

## 已运行检查

- `node --check src/index.js` → exit 0。
- `node --check test/cutover-preview-wiring.test.js` → exit 0。
- `node --test test/cutover-preview-wiring.test.js` → 3 tests / 3 pass / 0 fail，exit 0（日志：`.harness/runs/20261215-clotho-v2-impl/T12/tmp/focused-test.log`）。

## 未验证/未完成项（诚实清单）

- 未运行 `npm test` 或现有 `test/clotho-12-cutover.test.js`、`test/console-cutover-routes.test.js`、`test/gateway-delivery.test.js` 等全量/回归套件，不能据此声称全量通过。
- 未启动服务、未连接真实数据/账号/凭据、未联网，未执行真实备份、恢复、切换、回滚或维护窗口流程。
- 旧入口退役、旧模块/旧路由完整移除、全量测试补齐、控制台页面与真实平台验证等完整阶段要求未完成。
- 迁移预览只证明当前主流程的只读统计 provider 接线可用；不证明迁移计数、治理水位、备份清单 v2、真实 cutover 条件在真实数据上成立。
- 若后续 `MemoryStore` 接口名称/返回结构变化，`createMigrationPreviewProvider` 会退化为不可用/由 `CutoverService` 返回 `MIGRATION_PREVIEW_FAILED`/`MIGRATION_PREVIEW_UNAVAILABLE`，需要同步更新测试与接线。
