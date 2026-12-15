# Clotho 11 — 控制台恢复/切换最小接线（T11 / T13 / T13-R2 / T14 / T15 / T16 / T17 / T18 / T19 / T20 / T21 / T22）

本文件记录 `11-ConsoleRestore` 已落盘的前端/后端切片，不代表 11 阶段全量完成。

## 已实现

- 配置：`backup.httpRestoreEnabled` 默认 `false`；`validateBackup` 只接受布尔值；旧配置缺少该字段时经默认配置合并按 `false` 读取。公开配置不新增秘密字段。
- 装配：`src/index.js` 仅在 `backupManager` 可用时构造真实 `CutoverService`，传入 `root: stateRoot`、`backupManager` 与 `providers`。`controlDir` 未显式传入，沿用服务默认 `<stateRoot>/.cutover-control`。构造失败或备份 manager 不可用时不创建假服务，记录真实状态，`/api/cutover/*` 返回 503。
- 配置映射：`providers.httpRestoreEnabled` 为 getter，读取当前生效配置的 `backup.httpRestoreEnabled === true`；缺省或非 `true` 一律关闭。`previewMigration` 已由 T12 接入（见[12-Cutover](CLOTHO-12-CUTOVER-V2.md)）；接口缺失时仍如实返回 `MIGRATION_PREVIEW_UNAVAILABLE`。
- 路由：`createWebServer` 接受可选 `cutoverService`，存在时用现有 `assertRequestBoundary` + `requireBearer` 作为 `authorize(req)`，复用现有 JSON 读取/大小限制与脱敏 `sendJson`，在 `/api/cutover` 前缀上先于其它 API 匹配调用 `createCutoverRoutes`。无服务时返回 `503` JSON（`CUTOVER_UNAVAILABLE`）。
- 安全默认值：`POST /api/cutover/restore` 在 `httpRestoreEnabled` 非 `true` 时由路由返回 `403 RESTORE_HTTP_DISABLED`，不会执行恢复。未修改 `src/server/cutover-routes.js`，未放宽 `authorize`、恢复门或切根门。
- 兼容性：`/api/backups`、`/api/backup*`、`/api/restore/validate`、旧内联 `/api/bridges`、`/api/memories`、`/api/pause` 以及 `bridgeModuleManager` 路由逻辑保持可用；T13 起这些入口统一经过控制台 scope 门，`/api/memories` 与 `/api/console/memory` 复用同一组 memory helper（默认 `createLegacyStoreMemoryService` 适配时才落到旧 Store 方法），`/api/pause` 与 `/api/settings` 一样要求 `expectedVersion` CAS。

## T13 / T13-R2：统一控制台权限层与受控端点

### 权限层

- 新文件 `src/console/permissions.js` 定义控制台 scope：`config:read/write`、`console:read`、`ledger:read`、`memory:read/write`、`profile:read/write`、`persona:read/publish`、`bridge:read/manage`、`task:read/cancel`、`extension:read/manage`、`debug:manage`、`backup:read/create/upload`、`restore:validate/execute`、`cutover:read/write`，以及既有可能的 `governance:read/write`、`sticker:read/manage`、`qzone:read/manage`、`reconnect:manage`。
- `normalizeConsoleScopes(value)`：未注入 `consoleScopes` 时默认全部 scope（兼容旧单令牌部署）；显式数组/Set 只授权列出的已知 scope，未知名称抛 `TypeError` 拒绝启动，避免拼写错误静默提权。
- `createWebServer` 在 `/api` 请求中先执行 Host/Origin 边界校验与 Bearer 校验（失败 `401 UNAUTHORIZED` / `403 BAD_HOST` / `403 BAD_ORIGIN`），再调用 `requiredScopeForRoute(method, pathname)`，在任何正文读取、服务调用与 Store 访问之前检查 scope；缺失时返回 `403 { ok: false, error: "当前控制台令牌不具备该操作权限", code: "FORBIDDEN_SCOPE" }`，不泄露资源是否存在。未映射的 `/api` 路由按 `console:read` 保守处理。

### 新增/统一端点与 scope

- 记忆：`GET/POST/DELETE /api/console/memory`、`DELETE /api/console/memory/:id`；读取 `memory:read`，写入/删除 `memory:write`。经 `memoryOps`（注入的 `memoryService`，否则 `createLegacyStoreMemoryService(store)`）调用 `read/apply/clear/forget`，新路由不直接读写 Store；错误码：`MEMORY_UNAVAILABLE`(503)、`MEMORY_WRITE_REJECTED`(409 冲突/400 无效)、`MEMORY_CLEAR_REJECTED`(409/400)、`MEMORY_SCOPE_NOT_FOUND`(404)、`MEMORY_NOT_FOUND`(404)。
- 画像：`GET /api/console/profiles` 与 `GET /api/console/profiles/:fieldId/(history|explain)`，`profile:read`。只读调用 `profileService.view/history/explain`；缺服务 `PROFILE_UNAVAILABLE`(503)；`subjectKey` 缺失/空白、`limit`/`charBudget` 非正整数返回 400 `VALIDATION_ERROR`；`kinds` 支持逗号与重复参数。T16 起新增 `POST /api/console/profiles` 写入（见“T16”节）。
- 人格：`GET /api/console/persona`（`persona:read`，复用 `consoleView.effectivePersona()`）；原 `/api/console/persona/effective` 保持 `console:read`。T17 起新增 `/api/console/persona/drafts*` 草稿路由（见“T17”节）。
- 任务：`GET /api/console/tasks`（`task:read`），只调用 `candidateService.viewAll()`，不暴露执行/取消写操作；缺服务 `CANDIDATE_UNAVAILABLE`(503)。
- 扩展：`GET /api/console/extensions`（`extension:read`），只调用 `extensionCapabilities.list()`；缺服务或返回非数组 `EXTENSION_UNAVAILABLE`(503)。T18 起新增 `PATCH /api/console/extensions`（`extension:manage`），把四个扩展 ID 的启停映射到既有配置键（见“T18”节）。
- 配置/备份/校验：`GET/PATCH /api/settings`（`config:read/write`；PATCH 保留 `expectedVersion` CAS 与 `DEBUG_CONFIG_LOCKED` / `RESERVED_FIELD` / `VERSION_CONFLICT` / `VALIDATION_ERROR`）、`GET /api/backups`（`backup:read`）、`POST /api/backup`（`backup:create`）、`POST /api/backup/uploads`（`backup:upload`）、`POST /api/restore/validate`（`restore:validate`，仅校验不恢复）。
- 切换/恢复：`/api/cutover/status` `cutover:read`；`/api/cutover/backup` GET `backup:read` / POST `backup:create`；`/api/cutover/backup/validate` `restore:validate`；`/api/cutover/restore` `restore:execute`，默认 `httpRestoreEnabled=false` 时仍返回 `403 RESTORE_HTTP_DISABLED`（且不调用 `restoreToNewTarget`）；`preview-migration`/`switch`/`rollback` `cutover:write`。
- 旧入口兼容：`/api/memories`（`memory:read/write`）、`/api/pause`（`config:write`）、内联 `/api/bridges`（`bridge:read/manage`）继续工作；`POST /api/pause` 必须带 `expectedVersion`，版本冲突返回 409 `VERSION_CONFLICT`；已退役的 `POST /api/config`、`POST /api/chat`、`GET /api/export`、`POST /api/import` 仍返回 410。`public/` 未改动。
- 装配：`src/index.js` 向 `createWebServer` 传入既有 `candidateService`、`extensionCapabilities` 等；生产装配未注入受限 `consoleScopes`（默认全 scope），仅在显式注入时收紧。

### 测试结果（T13-R2，本机临时目录/回环端口）

- 新增 `test/console-permissions.test.js`（8 项）：无 Bearer 401；受限 `consoleScopes` 对新增与既有关键路由（memory/profiles/persona/tasks/extensions/settings/bridges/cutover/backups/backup/restore validate/旧 memories/旧 pause/ledger）全部 403 `FORBIDDEN_SCOPE` 且服务、Store、saveConfig 均未被调用；默认全 scope 兼容且旧 `/api/memories` 响应形状保持；memory 读写走 `memoryService` 不调用 Store 直写方法；tasks 仅调用 `viewAll()`；extensions 仅调用 `list()`；缺服务 503 错误码；profile 参数 400；memory 写冲突 409 / 拒绝 400；未知 scope 拒绝启动。
- 新增 `test/restore-flow.test.js`（5 项）：scope 门先于正文解析与业务调用（无 `restore:execute` 时即使 body 非法也先 403 `FORBIDDEN_SCOPE`）；默认 `httpRestoreEnabled=false` 时 `POST /api/cutover/restore` 返回 403 `RESTORE_HTTP_DISABLED`、`retryable:false` 且不调用任何切换/恢复方法、不修改配置；`/api/cutover/backup/validate` 与 `/api/restore/validate` 只调用校验方法，不触发恢复/切换/回滚；校验缺参 400；测试期间不创建备份/目标/撤权文件；无 Bearer 401。
- `node --check`：修改/新增的 `src/console/permissions.js`、`src/server.js`、`src/index.js` 及两个新测试文件均通过（exit 0）。
- 既有六个测试（`test/server.test.js`、`test/stage3-runtime-debug.test.js`、`test/clotho-12-cutover.test.js`、`test/stage8-backups.test.js`、`test/backup-restore.test.js`、`test/restore-governance.test.js`）共 38 项全部通过（38 pass / 0 fail / 0 skip）。
- 测试使用真实 `createWebServer` + `listenLocal(server, 0)` 的 `127.0.0.1` 临时回环端口、仅合成数据与假服务；未访问外部网络、未使用真实账号/令牌/数据根。未运行 `npm test` 或全量测试。

## T14：前端切片（统一 API、只读画像与候选任务）

- 记忆：`public/app.js` 的读取、新增、删除、清空均改走 `/api/console/memory`（删除为 `/api/console/memory/:id`）；保留原有确认弹窗、忙碌态、错误就地显示、scope 选择与对象/会话返回路径。`public/app.js` 中不再出现 `/api/memories`。
- 人格：生效快照改走 `/api/console/persona`，不再调用 `/api/console/persona/effective`；旧 `/api/console/persona/effective` 后端兼容路由保留不动。
- 扩展：列表改走 `/api/console/extensions`，按服务端真实字段展示 `enabled/available/status/reason/cost/degrade/message`（含费用未知不按 0 计）；失败保留上次成功列表并显示错误，503 `EXTENSION_UNAVAILABLE` 显示“扩展能力视图不可用”。表情库/贴纸控件未移除。
- 用户画像：在现有人格用途页新增只读面板（`#profilePanel`），输入 `subjectKey` 点击“读取画像”调用 `GET /api/console/profiles?subjectKey=...`；字段、`rendered` 与失效字段计数均以纯文本渲染，错误可读，清空旧内容；T14 当时没有写入、发布或删除按钮，未新增路由。T20 已在该面板内补上最小写入表单（见“T20”节），原读取控件与读取行为保持不变。
- 候选任务：在现有维护任务目录页新增只读面板（`#candidateTasksPanel`），调用 `GET /api/console/tasks`，展示每个 producer 的 `producerId/capability/produced`、读取错误与每个 candidate 的 `allowed`/`reason`/`code`；没有执行、发送或取消按钮，503 `CANDIDATE_UNAVAILABLE` 可读，失败保留上次成功视图；未新增路由。
- 任务架构：仍是 4 根 16 页（run / objects / robot / maintenance）；`public/task-routes.js` 未改，未新增页面。
- 测试：新增 `test/console-ui-migration.test.js`（静态接口断言 + 假 DOM 冒烟，覆盖统一端点、只读渲染、503 保留旧列表、记忆读写清空）；`test/stage8-ui.test.js` 仅把假记忆响应路径从 `/api/memories` 更新为 `/api/console/memory`，未削弱原断言。子代理因宿主 bash access guard 未运行验证；父在 T14 补跑：`node --check public/app.js`、`node --check test/console-ui-migration.test.js` 通过，新增测试 3/3 通过（exit 0）、`stage8-ui` 14/14 通过（exit 0）。父只修正了新测试夹具中假记忆响应的 `items` 与真实 API `memories` 字段不一致，未改生产代码。
- 兼容与边界：未修改 `src/`，未删除任何旧服务端兼容端点，未开启 HTTP restore、未做真实备份/恢复/切换、未改配置默认值、未启动正式服务或真实账号/网络；父验收后由主提交，未推送 Git。

## T15：人格发布控制台 API 切片

- 路由：`POST /api/console/persona` 复用现有 Host/Origin + Bearer 与 `requiredScopeForRoute`（`persona:publish`）；`GET /api/console/persona` 保持 `persona:read` 与原有只读响应不变。
- 输入：JSON body 原样交给 `PersonaPublishService.publish(body)`：`draftId`（非空安全字符串）、`expectedVersion`（非负整数，现有版本或新人格 0）、可选 `expectedDraftRev`（正整数）。不从 query/凭据推断或补全这些字段；草稿批准摘要、版本乐观锁、事务与快照失效都由服务负责，server 不直接写 SQLite/快照。
- 输出：成功返回 200，响应 `{ ok: true, ...value }`（服务 value 字段原样展开，如 `createdPersona/personaId/packageId/packageRev/previousVersion/contentHash/approvalHash/draftId/draftRev/affectedAccounts`）；失败保留服务 `ok:false/code/message/retryable`，服务带 `status:409`（如 `APPROVAL_STALE`、`PERSONA_VERSION_CONFLICT`、`DRAFT_VERSION_CONFLICT`）返回 409；无 status 时含 `NOT_FOUND` 的错误码返回 404（如 `DRAFT_NOT_FOUND`），其余返回 400（如 `INVALID_PUBLISH`），不会改写成 200。
- 未装配：`createWebServer` 新增可选参数 `personaPublishService = null`；未装配或服务缺少 `publish` 时 POST 返回 503 `PERSONA_PUBLISH_UNAVAILABLE`，不调用任何服务、不冒充成功。
- 装配：`src/index.js` 使用现有 `storage`、`personaService`、`personaSnapshotService` 构造 `PersonaPublishService` 并注入 `createWebServer`；`now` 使用默认 `Date.now`。`src/console/permissions.js` 未改动（POST 已映射 `persona:publish`，`/api/console/persona/effective` 保持 `console:read`）。
- 安全/错误：使用现有 `readJsonBody`（application/json、大小限制）与 `asSafeError`；未知异常返回 500 `INTERNAL_ERROR`，不回显堆栈或密钥；`sendJson` 继续脱敏。
- 测试：新增 `test/console-persona-publish.test.js`（6 项）：缺 `persona:publish` scope 时 POST 403 且不调用服务；有 scope 时 body（含 `draftId/expectedVersion/expectedDraftRev`）原样透传（query 参数不参与）并返回 200 与服务结果；服务 409 → HTTP 409、`DRAFT_NOT_FOUND` → 404、`INVALID_PUBLISH` → 400，均无伪造成功；未装配服务 503 `PERSONA_PUBLISH_UNAVAILABLE`；GET 只读不调用 publish、无 Bearer 401。另有真实 `PersonaPublishService` 用例：临时 SQLite 中创建并批准最小草稿，POST 成功发布 200，重复提交返回 409 `APPROVAL_STALE` 且 `persona_packages` 仍只有 1 行；缺 `draftId` 返回 400。
- 验证：`node --check` 通过 `src/index.js`、`src/server.js`、`src/console/permissions.js`、`test/console-persona-publish.test.js`；`node --test test/console-persona-publish.test.js test/console-permissions.test.js test/server.test.js` 共 30 项通过（30 pass / 0 fail / 0 skip，exit 0，临时回环端口与合成数据）。未运行 `npm test`/全量。
- 边界：本次未实现草稿创建/修改/批准、审批列表、版本回滚/历史/导出/复制、账号绑定、导入等子路由（草稿 HTTP 路由后由 T17 补齐，见下节）；未新增前端发布面板/按钮，未修改 `public/`；旧 `/api/memories`、`/api/pause`、内联 `/api/bridges`、`/api/console/persona/effective` 均保留；未开启 `httpRestoreEnabled`、未执行真实恢复/切换、未访问真实数据/网络/账号、未重启正式服务、未 Git 提交/推送。

## T16：画像写入控制台 API 切片

- 路由：新增 `POST /api/console/profiles`，复用 Host/Origin + Bearer 校验与 `requiredScopeForRoute`（POST 需 `profile:write`，GET/详情仍为 `profile:read`）；只读 `GET /api/console/profiles` 与 `GET /api/console/profiles/:fieldId/(history|explain)` 行为不变。
- 输入：JSON body 必须为对象，`action` 只能是 `ingest`、`correct`、`forget`；缺失/未知/非字符串 action 返回 400 `VALIDATION_ERROR` 且不调用服务。去掉 `action` 后其余 body 字段作为 input，以本机 `consoleMemoryAccess()`（`purpose:"admin_audit"`、`local/local` 路由、owner actor）调用 `profileService[action](access, input)`；不调用白名单外方法，body/query 不能控制 access，也不在路由层复制来源/受众规则。`correct` 与 `forget` 必须显式带正整数 `expectedRev`，缺省/非法值返回 400 `VALIDATION_ERROR` 且不调用服务；路由不自动补当前版本。
- 输出/错误：服务返回成功结果（如 `created/changed/updated/confirmed/pending_confirmation/forgotten`）时 200 `{ ok:true, ...result }`；`not_found` → 404（`code` 用服务 `reason` 或稳定 code `FIELD_NOT_FOUND`）、`forbidden` → 403、`invalid` → 400、`conflict`/`blocked` → 409，失败响应保留 `reason`、`fieldId`、`rev`、`outcome`（原值含 null 一并保留）。`blocked` 的 `SOURCE_ROUTE_DENIED`/`SOURCE_RETRACTED`/`SOURCE_NOT_CURRENT` 一律 409，不冒充成功。服务抛 `TypeError` 转 400 `VALIDATION_ERROR`；其它异常走既有安全 500 `INTERNAL_ERROR`，不泄露堆栈/密钥；服务返回非对象按内部错误 500。未装配 `profileService` 或缺少对应方法时 503 `PROFILE_UNAVAILABLE`。
- 测试：新增 `test/console-profile-write.test.js`（10 项）：缺 `profile:write` scope 的 POST 403 且不调用服务（GET 仍可读）；ingest 去 action 透传、query/body access 不影响访问上下文、200 保留结果；三类 blocked → 409；correct 的 409/404/403/400 映射与缺省/非法 expectedRev 400 不调用；forget 成功/冲突与显式 expectedRev；未知 action 与非对象 body 400；TypeError→400、其它异常/非对象→500 不泄露；缺服务 POST/GET 503；GET 只读、PUT 405、无 Bearer 401；真实 ProfileService 临时 SQLite 合成用例完成 ingest→correct→forget、陈旧 expectedRev 409 不写入且历史 3 版。
- 验证：`node --check src/server.js`、`node --check test/console-profile-write.test.js` 通过（exit 0）；`node --test test/console-profile-write.test.js test/console-permissions.test.js test/server.test.js` 共 34 项通过（34 pass / 0 fail / 0 skip，exit 0，临时回环端口与合成数据）。未运行 `npm test`/全量。
- 边界：T16 当轮未新增前端画像写 UI/按钮，未改 `public/`（T20 已补齐写入前端，见下节）；未实现人格草稿/修改/批准/审批列表、账号绑定/导入等子路由；未实现任务取消或扩展管理写子路由；旧 `/api/memories`、`/api/pause`、内联 `/api/bridges` 保留未退役；未开启 `httpRestoreEnabled`，未执行真实备份/恢复/切换，未访问真实数据/网络/账号、未重启正式服务、未 Git 提交/推送。

## T17：人格草稿控制台 API 切片

- 路由：新增 `GET/POST /api/console/persona/drafts`、`GET /api/console/persona/drafts/:draftId`、`GET /api/console/persona/drafts/:draftId/materials`、`PATCH /api/console/persona/drafts/:draftId`、`POST /api/console/persona/drafts/:draftId/approve`，在新路由内复用 Host/Origin + Bearer 与既有 `readJsonBody`/`sendJson`/`asSafeError`。集合路由只允许 GET/POST，详情只允许 GET/PATCH，素材只允许 GET，批准只允许 POST，其它方法 405 `METHOD_NOT_ALLOWED`。额外路径段、尾斜杠等嵌套路径 404 `NOT_FOUND`。
- 服务映射：沿用现有 `PersonaDraftService`，路由不直接写 SQLite：集合 GET 调用 `listDrafts({ personaId })`（`personaId` 去空白后非空才传，否则传 `{}`）；集合 POST 调用 `createDraft(body)`；详情 GET 调用 `getDraft(draftId)`；素材 GET 调用 `getDraftMaterials(draftId)`；详情 PATCH 调用 `updateDraft(draftId, body)`；批准 POST 调用 `approveDraft(draftId, body)`。写路由仅在方法、服务与 ID 校验通过后读取 JSON；body 必须是普通对象，解析后的对象原样传给服务，不增删字段。用户提供的 `:draftId` 经安全 URL 解码并按草稿服务同一安全 ID 规则校验（拒绝空、`..`、编码斜杠/百分号等非法值，非法编码 400 `BAD_PATH`，非法 ID 400 `VALIDATION_ERROR`），不存在路径穿越或额外段匹配。
- 权限映射：`src/console/permissions.js` 中 `/api/console/persona/drafts` 及其子路径 GET 映射 `persona:read`，非 GET（创建/修改/批准等）映射 `persona:publish`；`/api/console/persona` 的 GET/POST 与 `/api/console/persona/effective` 既有映射不变。scope 校验仍先于正文读取与业务调用。
- 装配/未装配：`src/index.js` 使用现有已初始化 `storage` 在 `PersonaPublishService` 之后构造 `PersonaDraftService(storage)` 并注入 `createWebServer`；`createWebServer` 新增可选参数 `personaDraftService = null`。未装配服务或缺少对应方法时返回 503 `PERSONA_DRAFTS_UNAVAILABLE`（消息包含 PersonaDraftService），不冒充成功、不调用其它服务。
- 输出/错误：服务成功时 200：普通对象值展开为 `{ ok: true, ...value }`，其它值（包括列表/素材数组、null）返回 `{ ok: true, value }`。失败时优先使用服务整数 `status`（400–599）；否则错误码含 `NOT_FOUND` 映射 404，其余 400；响应保留 `ok:false/code/message/retryable`（`retryable` 仅在布尔值时保留），服务未提供 code/message 时回退 `PERSONA_DRAFT_FAILED` / `人格草稿操作失败`。缺 code/message 不编造成功；服务异常走既有安全 500 `INTERNAL_ERROR`。
- 测试：新增 `test/console-persona-drafts.test.js`（8 项）：`persona:read` 可读草稿列表/详情/素材但写操作 403、仅有 `persona:publish` 时读操作 403 且服务不被调用；未装配服务或缺少方法 503 `PERSONA_DRAFTS_UNAVAILABLE`；列表 `personaId` 去空白后按需过滤；创建/读取/素材/修改/批准的路由解码、body 原样透传与成功形状；服务 409/404/400 与无有效 status 时的回退映射；写路由非对象 body 400 且不调用服务；405 与非法 ID/嵌套/尾斜杠不调用服务；真实 `PersonaDraftService` 临时 SQLite 用例完成创建→列表→素材→修改→批准，陈旧版本 409、缺失 404、缺 edits 400。`test/console-permissions.test.js` 扩展 scope 直接映射与 401/403 路由列表。
- 验证：`node --check` 通过 `src/server.js`、`src/index.js`、`src/console/permissions.js`、`test/console-persona-drafts.test.js`、`test/console-permissions.test.js`（exit 0）；`node --test test/console-persona-drafts.test.js test/console-permissions.test.js test/console-persona-publish.test.js test/server.test.js` 共 39 项通过（39 pass / 0 fail / 0 skip，exit 0，临时回环端口与合成数据）。未运行 `npm test`/全量，不构成全量或上线证明。
- 边界：未实现前端草稿 UI/按钮，未改 `public/`；未新增服务、未删除旧路由或旧 `/api/memories`、`/api/pause`、内联 `/api/bridges`；未启用真实恢复/切换、未访问真实数据/账号/网络、未重启正式服务、未 Git 提交/推送。仍未实现审批列表、版本回滚/历史/导出/复制、账号绑定、导入等子路由。

## T18：扩展启停控制台 API 切片

- 路由：在 `src/server.js` 现有 `/api/console/extensions` 分支内新增 `PATCH`；`GET` 路径、`extensionCapabilities.list()` 调用与 503 `EXTENSION_UNAVAILABLE` 语义保持不变，其它方法仍 405 `METHOD_NOT_ALLOWED`。复用既有 Host/Origin + Bearer 校验、scope 门与 `readJsonBody`/`sendJson`/`asSafeError`，未新增服务或第二套管理器。
- 请求校验：body 必须是普通对象，只允许 `expectedVersion`、`extensionId`、`enabled` 三个字段。未知字段、未知/原型键 `extensionId`、非布尔 `enabled`、缺失/非正整数 `expectedVersion` 返回 400 `VALIDATION_ERROR`；非法 JSON/非 JSON 内容类型沿用 `readJsonBody` 的 400 `BAD_JSON` / 415 `BAD_CONTENT_TYPE`。校验通过后若 debug 会话处于 active/closing，返回 409 `DEBUG_CONFIG_LOCKED`，不调用保存。
- 配置映射与持久化：`vector` → `{ vector: { enabled } }`、`qzone-space` → `{ qzoneSpace: { enabled } }`、`media-input` → `{ inputMedia: { enabled } }`、`media-generation` → `{ mediaGeneration: { enabled } }`。调用既有 `saveConfig(stateRoot, patch, { expectedVersion })` 走原配置校验/CAS，保存成功后 `await configChanged?.(saved)`；版本冲突映射 409 `VERSION_CONFLICT`，配置校验 `TypeError` 映射 400 `VALIDATION_ERROR`，其它异常走既有安全 500 `INTERNAL_ERROR`（不泄露内部消息）。
- 响应：200 `{ ok: true, extensionId, enabled, version, config, effectiveAt }`，其中 `config` 为 `publicConfig(saved)`（递归脱敏 `secret`/`apiKey`/`token` 键），`effectiveAt` 为保存后的 ISO 时间戳。只持久化既有配置开关并通知 `configChanged`；不创建新 manager、不直接启停扩展运行时，也不代替真实重启/权限或运行时验收。
- 权限映射：`src/console/permissions.js` 既有规则已将 `/api/console/extensions` 的 GET/HEAD 映射 `extension:read`、其它方法（含 PATCH）映射 `extension:manage`，本次无需改权限实现；`test/console-permissions.test.js` 追加 PATCH 的 401/403 路由列表与直接 scope 映射断言。
- 测试：新增 `test/console-extension-manage.test.js`（5 项）：四个扩展 ID 的 200 映射、CAS `expectedVersion` 与 `configChanged` 调用、公开配置无密钥及关闭开关；非法 body 表驱动 400 `VALIDATION_ERROR` 与 400 `BAD_JSON` 且不写配置；409 版本冲突、TypeError→400、其它异常→500 且均不调用 `configChanged`；debug active 409 `DEBUG_CONFIG_LOCKED`；`extension:read` 只可 GET、`extension:manage` 只可 PATCH、无 Bearer 401、POST/PUT/DELETE 405 且不保存配置。
- 验证：`node --check` 通过 `src/server.js`、`test/console-extension-manage.test.js`、`test/console-permissions.test.js`（exit 0）；`node --test test/console-extension-manage.test.js test/console-permissions.test.js test/server.test.js` 共 31 项通过（31 pass / 0 fail / 0 skip，exit 0；临时回环端口、合成配置与假服务）。未运行 `npm test`/全量，不构成全量或上线证明。
- 边界：未改 `public/` 前端或新增扩展管理 UI；未实现安装/卸载/执行等更广扩展管理、未另建扩展管理器或直接启动扩展运行时；未访问真实数据/账号/网络、未重启正式服务、未 Git 提交/推送。

## T19：扩展启停前端切片

- 入口：在既有 `#extensionsConsoleList` 的每行末尾渲染启用/停用按钮，仅 `vector`、`qzone-space`、`media-input`、`media-generation` 四个 ID 显示按钮；未知 ID（如贴纸库）保持只读，未新增路由/页面/管理器。`#extensionsConsoleDetail` 同步说明只有四个已知扩展可切换、保存配置开关不代表运行时启动；费用/降级/状态仍按 GET 原样展示。
- 交互：按钮为原生 `button`（`type="button"`），带 `aria-label`（如 `启用扩展 vector`/`停用扩展 vector`）与 `aria-busy`；忙碌时显示“处理中…”并禁用所有切换按钮，避免并发重复提交；按钮文本按服务端 `enabled` 显示“启用”或“停用”。
- CAS/刷新：点击不以本地旧版本冒充服务端版本；`state.settingsVersion === null` 时先 `loadSettings()`，仍无版本则取消且不发 PATCH。PATCH `/api/console/extensions` 只发送 `{expectedVersion: state.settingsVersion, extensionId, enabled: !item.enabled}`；成功后用响应中的数值 `version` 更新 `state.settingsVersion`，再依次 `loadSettings()`、`loadExtensions()` 刷新，并只提示“已保存扩展…的启用/停用配置”，不声称扩展运行时已启动。响应缺少有效版本时提示并重新读取，不假装成功。
- 拒绝与错误：发送前若 `state.settingsDirty`、`state.settingsLocked` 或存在未解决的 `taskState.reviewConflict.entries`，直接显示可读错误与 toast 且不发 PATCH。`VERSION_CONFLICT` 显示已过期说明；无草稿/锁/冲突时刷新设置版本与扩展列表后允许重试，草稿存在时保留草稿不清空；`DEBUG_CONFIG_LOCKED`/400 校验错误显示服务端消息；503/网络错误保留上次列表与按钮以便重试；任何失败不凭本地推断状态。
- 测试：扩展 `test/console-ui-migration.test.js`：静态断言仅四个 ID 集合、PATCH 形状/版本字段/拒绝分支与无 `innerHTML`；假 DOM 加入 `vector` 已知扩展，断言仅已知行有按钮、未知贴纸行只读；覆盖点击启用发送当前 `expectedVersion` 的 PATCH、成功后先刷新设置再刷新扩展并切换为“停用”、debug 锁错误保留旧行、`VERSION_CONFLICT` 刷新后重试使用新版本并成功停用。`node --check public/app.js` 通过；`node --test test/console-ui-migration.test.js test/stage8-ui.test.js` 17 项通过（17 pass / 0 fail / 0 skip，exit 0）。未运行全量测试或真实浏览器。
- 边界：子代理改 `public/app.js`、对应测试与本文档；父代理另修正 `public/index.html` 的扩展页静态说明，使其不再声称全部扩展只读。未新增路由/页面/管理器、未实现安装/卸载/执行、未开启/重启真实服务、未访问真实账号/网络/数据根；真实浏览器与运行时切换验收仍未完成。

## T20：画像写入前端切片

- 入口：在既有 `#profilePanel`（`robot/persona` 页）内新增可折叠的原生表单（`#profileWriteForm`，位于 `<details>` 中），面板标题与说明改为“读取与写入”；保留 `profileSubjectKey`/读取按钮/`profileError`/`profileReason`/`profileRendered`/`profileList` 等原 id 与读取行为。仍是 4 个任务根、16 个路由，未新增页面、路由或导航项。
- 表单：`action` 支持 `ingest`/`correct`/`forget`，字段随 action 显示/隐藏；含原生带 label 的 `kind`、`fieldKey`、`category`、`label`、`value`、`fieldId`、`expectedRev`、`intent`、`reason` 控件，ingest 的 `subjectKey` 取上方读取区当前输入。`expectedRev` 为空输入框、没有预填值，必须按列表中的 `rev` 手动填写；`intent` 仅提供服务端允许的 `confirm`/`correct`/`change`/`wrong`/`retract`/`forget`/`misattributed`/`ambiguous`。
- 请求与校验：只调用现有 `POST /api/console/profiles`，不传 `access`；UI 在发请求前校验 action、ingest 必填项与正整数 `expectedRev`（拒绝空、0、负数、小数、非数字），不合法时就地显示可读错误且不发请求。correct 不带 `subjectKey`，forget 不带 `intent`/内容字段，空的可选字段不发送；未修改服务端 scope 或路由。
- 确认与状态：`forget` 以及 `correct` 的 `retract`/`forget` 意图提交前调用确认；取消时不发请求并保留输入。提交中禁用提交按钮并忽略重复提交；失败保留全部输入，用现有 `getErrorMessage` 展示服务端可读错误，409 额外提示重新读取核对最新 rev。成功在面板显示 `outcome`/`fieldId`/`rev`/`status`（纯文本），随后复用现有 `loadProfile()` 读取流程刷新当前 subject。
- 元信息与样式：画像列表在原有字段渲染旁增加只读 `fieldId`/`rev` 纯文本行（`safeServerText` 处理），不改变读取接口或 JSON；`public/styles.css` 仅追加写入表单/结果所需最小样式类。
- 测试：扩展 `test/console-ui-migration.test.js`（仍为 3 个顶层测试，原静态/假 DOM 断言未删除或削弱）：覆盖表单与 label/action 选项存在、`expectedRev` 无预填、字段随 action 显示隐藏、ingest/correct/forget 请求体与不传 access、缺失 fieldId/fieldKey 与非法 expectedRev 不发请求、confirm 取消/确认、繁忙禁用防重复、400/409/403/503 可读错误与输入保留、成功显示结果并刷新当前 subject。验证：`node --check public/app.js` 通过（exit 0）；`node --test test/console-ui-migration.test.js test/stage8-ui.test.js` 共 17 项通过（17 pass / 0 fail / 0 skip，exit 0）。
- 边界：仅改 `public/index.html`、`public/app.js`、`public/styles.css`、`test/console-ui-migration.test.js` 与本文档；未改 `src/`、服务端、权限 scope 或其它页面。测试只在假 DOM/假 fetch 与本机 Node 内进行，未运行真实浏览器、真实后端/服务、真实账号/网络/数据根，未运行全量测试，未 Git 提交/推送；真实浏览器交互、可访问性实操与运行时行为仍未验证。

## T21：人格草稿最小前端切片

- 入口：在既有 `robot/persona` 页（`#personaEffectiveHost` 与画像面板下方）新增默认折叠且仅在该用途页显示的 `<details>` 面板 `#personaDraftPanel`；保留 4 个任务根、原路由/导航与旧入口，不新增页面、路由、依赖或外部资源。面板文案明确“批准只是草稿批准，不等于 publish”。
- 接口与表单：仅复用现有 `GET/POST /api/console/persona/drafts`、`GET /:draftId`、`GET /:draftId/materials`、`PATCH /:draftId`、`POST /:draftId/approve`，走现有 `requestJson`/Bearer 与权限边界。列表支持可选 `personaId` 过滤并纯文本显示摘要；创建只把非空行作为字符串数组 `materials`，按需发送 `id`/`personaId`，不发送 `access` 或服务端控制字段，成功后刷新列表并选中新草稿；`expectedRev` 由用户按 `draftRev` 手动填写。
- 详情/编辑/批准：字段（path/value/decision 等）与素材（id/kind/content）以只读纯文本安全渲染，不使用 `innerHTML` 拼接动态数据。单条编辑支持 `accept`/`reject`/`unknown`/`edit`，`edit` 必填 `value`；失败保留表单值并在面板内显示 code/message，409 提示重新读取当前版本且不自动覆盖或重试。批准前用 `window.confirm` 明确确认（批准不等于发布），取消不发请求；成功后刷新列表/详情/素材并显示结果，不调用任何 publish 端点。
- 忙碌态与错误：进行中禁用对应操作按钮并忽略重复提交；400/409/403/503 与网络失败使用现有安全错误展示并保留用户输入和当前选择（403 沿用现有 token 失效提示）。
- 测试：扩展 `test/console-ui-migration.test.js`（新增第 3 个顶层静态测试，保留原有顶层测试与断言），覆盖静态面板/必需控件/安全渲染、假 DOM 下列表、创建并刷新、详情/素材、PATCH 单条编辑、批准确认与取消、繁忙防重复、503/409/403 错误保留输入与选择、无自动 publish。验证：`node --check public/app.js` 通过（exit 0）；`node --test test/console-ui-migration.test.js test/stage8-ui.test.js` 共 18 项通过（18 pass / 0 fail / 0 skip，exit 0）。
- 边界：仅改 `public/index.html`、`public/app.js`、`public/styles.css`、`test/console-ui-migration.test.js` 与本文件；未改 `src/`、服务端路由、权限 scope、其他测试/文档、`README.md`、`AGENTS.md` 或包/锁文件。未运行全量测试、`npm`、`git`，未启动真实服务、真实浏览器或访问网络，未读取真实数据/凭据；真实浏览器交互、可访问性/视觉实测、真实后端权限 token 与并发交互仍未验证。

## T22：人格草稿发布前端切片

- 入口：仅扩展现有 `#personaDraftPanel`，新增最小“发布已批准草稿”表单 `#personaDraftPublishForm`；仍无新路由/导航/页面/后端 API，批准仍绝不自动发布。
- 字段与校验：只读 `#personaDraftPublishDraftId` 显示当前选中草稿，未选择草稿时提示先选草稿并阻止请求；`expectedVersion` 必填且必须由用户手动填非负安全整数（新人格填 0，已有人格按当前生效版本），不预填、不猜测；`expectedDraftRev` 可选，仅填写时校验为正安全整数并随请求发送。客户端校验失败显示可读错误、不发请求、不弹确认。
- 确认与请求：提交前调用 `window.confirm`，明确列出 draftId、expectedVersion、发布会改变当前生效人格（填写 expectedDraftRev 时一并列出）；取消时不发请求并保留输入。确认后仅复用现有 `POST /api/console/persona`，body 恰为 `{draftId, expectedVersion}`，仅在填写 `expectedDraftRev` 时附带该字段；不发送空值或 `access`。发布中禁用提交按钮并忽略重复提交。
- 成功与失败：成功显示纯文本安全摘要（`createdPersona`/`personaId`/`packageRev`/`previousVersion`/`draftId`/`draftRev` 等），随后调用现有 `loadPersonaEffective` 刷新当前生效人格，再刷新草稿列表并重选当前草稿详情。400/409/403/503 与网络失败保留全部输入和当前选择，显示可读 code/message，不自动重试/覆盖/发布；403 沿用现有 token 失效提示。批准只刷新草稿，仍不调用 publish。
- 安全与样式：所有动态内容沿用现有安全文本 helper/`textContent` 渲染，不引入 `innerHTML` 动态拼接、依赖、字体或 CDN；`public/styles.css` 仅追加只读输入的最小样式。
- 测试：扩展 `test/console-ui-migration.test.js`（保留原顶层测试与既有断言），覆盖静态只读与安全渲染、未选择草稿、expectedVersion/expectedDraftRev 校验、取消不请求、确认文案与请求路径/body（含 expectedVersion 0 与省略 expectedDraftRev）、发布中防重入、成功摘要与刷新、400/409/403/503/网络失败保留输入且不假成功（含生效人格版本冲突与 expectedDraftRev 草稿版本冲突两种 409）、批准不自动 publish。验证：`node --check public/app.js` exit 0；`node --test test/console-ui-migration.test.js test/stage8-ui.test.js` 18 项通过（18 pass / 0 fail / 0 skip，exit 0）。仅假 DOM/假 fetch/本机 Node；未运行全量、`npm`、`git`，未启动真实服务/浏览器/网络，未读取真实数据/凭据。另记录一次在错误工作目录执行 `node --check public/app.js` 的 `MODULE_NOT_FOUND`（exit 1），随后在仓库根按批准命令复跑通过。
- 边界：仅改 `public/index.html`、`public/app.js`、`public/styles.css`、`test/console-ui-migration.test.js`、本文件与 T22 产物；未改 `src/`、服务端、其他测试/文档、`README.md`、`AGENTS.md` 或包/锁文件。真实浏览器交互、可访问性/视觉、真实后端权限 token 与并发发布行为仍未验证。

## 边界与未覆盖

- T14 已修改 `public/` 前端页面与客户端操作，T19 已增加四个已知扩展的启停按钮，T20 已补画像写入表单，T21 已补人格草稿最小前端面板，T22 已补批准草稿的手动发布表单（见上节）；T17 新增人格草稿 API、T18 新增扩展启停 API，T21/T22 现已提供对应草稿前端入口。其余控制台 API 入口/统一视觉导航仍以既有实现为准，11 阶段未做真实浏览器验收。
- 仍未实现人格草稿的版本回滚/历史/导出/复制等更广管理能力、账号绑定/导入子路由、任务取消、扩展安装/卸载/执行等更广管理子路由、旧入口退役与真实恢复；这些不在 T16/T17/T18/T19/T20/T21/T22 范围内。
- 旧入口 `/api/memories`、`/api/pause`、内联 `/api/bridges` 仅保持兼容并加 scope 门（`/api/pause` 已要求 `expectedVersion` CAS），尚未按迁移计划退役/删除；`/api/memories` 在未注入真实 `memoryService` 时仍由 `createLegacyStoreMemoryService` 适配到旧 Store 方法。
- T12 已接入 `createMigrationPreviewProvider`（`src/index.js`）；未执行或验证真实备份、恢复、切换、回滚；`backup.httpRestoreEnabled` 仍默认 `false`，未启用 HTTP restore，未验证真实备份目录、治理日志、活动根切换。
- 未启动或重启正式服务，未做真实浏览器、真实账号、外部网络、真实数据根验收；测试只在临时回环端口与合成服务内进行。
- 未改 `src/cutover/service.js`、`src/cutover/management.js` 及备份核心算法；本切片依赖其既有安全语义。
- 未运行全量测试；阶段 4/input-media 等既有失败未在本任务处理。上一轮 T13 因宿主命令访问范围拒绝未完成测试/文档，T13-R2 已补齐上述复核、测试与文档。

## 配置/运维提示

- 默认部署无需修改配置；`/api/cutover/status` 可用，`/api/cutover/restore` 保持 403 关闭。
- 仅在明确维护授权后，才能通过配置保存 `backup.httpRestoreEnabled: true` 并重启加载。改变该键不会自动执行恢复，也不会切换活动根。
- 启用或调整配置后仍需要通过现有 Host/Origin + Bearer 校验访问；不存在第二监听端口或绕过入口。
