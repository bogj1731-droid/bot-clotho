# Clotho 11 — 控制台恢复/切换最小接线（T11）

本次只完成 `11-ConsoleRestore` 的最小安全集成切片，不代表 11 阶段全量完成。

## 已实现

- 配置：`backup.httpRestoreEnabled` 默认 `false`；`validateBackup` 只接受布尔值；旧配置缺少该字段时经默认配置合并按 `false` 读取。公开配置不新增秘密字段。
- 装配：`src/index.js` 仅在 `backupManager` 可用时构造真实 `CutoverService`，传入 `root: stateRoot`、`backupManager` 与 `providers`。`controlDir` 未显式传入，沿用服务默认 `<stateRoot>/.cutover-control`。构造失败或备份 manager 不可用时不创建假服务，记录真实状态，`/api/cutover/*` 返回 503。
- 配置映射：`providers.httpRestoreEnabled` 为 getter，读取当前生效配置的 `backup.httpRestoreEnabled === true`；缺省或非 `true` 一律关闭。`previewMigration` 未接入，保留 `MIGRATION_PREVIEW_UNAVAILABLE` 的如实返回。
- 路由：`createWebServer` 接受可选 `cutoverService`，存在时用现有 `assertRequestBoundary` + `requireBearer` 作为 `authorize(req)`，复用现有 JSON 读取/大小限制与脱敏 `sendJson`，在 `/api/cutover` 前缀上先于其它 API 匹配调用 `createCutoverRoutes`。无服务时返回 `503` JSON（`CUTOVER_UNAVAILABLE`）。
- 安全默认值：`POST /api/cutover/restore` 在 `httpRestoreEnabled` 非 `true` 时由路由返回 `403 RESTORE_HTTP_DISABLED`，不会执行恢复。未修改 `src/server/cutover-routes.js`，未放宽 `authorize`、恢复门或切根门。
- 兼容性：`/api/backups`、`/api/backup*`、`/api/restore/validate`、旧内联 `/api/bridges`、`/api/memories`、`/api/pause` 以及 `bridgeModuleManager` 路由逻辑均未改动。

## 边界与未覆盖

- 未新增或修改 `public/` 控制台页面、控制台 API 入口、统一视觉导航或客户端操作；11 阶段页面/统一控制台未完成。
- 未接入 `previewMigration` provider；未执行真实备份、恢复、切换或回滚，也未验证真实备份目录、治理日志、活动根切换。
- 未启动或重启正式服务，未做真实浏览器、真实账号、网络、真实数据根验收；测试只在临时目录和内存内触发 HTTP handler，不监听真实端口。
- 未改 `src/cutover/service.js`、`src/cutover/management.js` 及备份核心算法；本切片依赖其既有安全语义。
- 未运行全量测试；阶段 4/input-media 等既有失败未在本任务处理。

## 配置/运维提示

- 默认部署无需修改配置；`/api/cutover/status` 可用，`/api/cutover/restore` 保持 403 关闭。
- 仅在明确维护授权后，才能通过配置保存 `backup.httpRestoreEnabled: true` 并重启加载。改变该键不会自动执行恢复，也不会切换活动根。
- 启用或调整配置后仍需要通过现有 Host/Origin + Bearer 校验访问；不存在第二监听端口或绕过入口。
