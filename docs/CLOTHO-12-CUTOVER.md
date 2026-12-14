# Clotho 12-Cutover 统一切换 / 备份 / 恢复入口

状态：实现完成，定向测试通过；真实服务接入与平台验证不在本任务范围，相关项标为 unknown。

## 边界

- 复用现有主库/年库、写屏障、`backup.js` 清单与原子写目录、`backup-manager.js` 调度/快照、`restore-governance.js` 治理重放与 `restore-state.js` 恢复门；**不新增第二个数据库或第二套备份/恢复实现**。
- 控制面只写元数据：`data/cutover-state.json`（活动根内）、`.cutover-control/active-root.json`、`cutover-operations.json`、`restore-operations.json`；不保存正文、配置、凭据、账号信息或日志路径到备份清单。
- 旧路径 `store_memories` 在切换状态中声明 `oldPaths.storeMemories="forbidden"`、`legacyWrites=false`，备份授权清单声明 `singleWriter=true`、`dualWriteAllowed=false`；`CutoverService` 在切换后管理面给出 `legacyWrite.enabled=false`，不提供旧路径写入回退。

## 模块

- `src/cutover/constants.js`：格式/版本常量（manifest v2、authority v1、governance log v2、schema 可读上限 17）、新权威数据类别与表清单、控制面文件名。
- `src/cutover/cutover-state.js`：`CUTOVER_STATE_REL="data/cutover-state.json"`、`validateCutoverState`、`readCutoverStateSync`（畸形拒绝而非当 legacy）、`writeCutoverStateSync`（0600 + fsync + rename 原子写）。状态记录 `storageVersion/memoryStorageVersion="memory-v1"`、`singleWriter`、`oldPaths`、`cutoverRevision`、迁移计数（`imported+held+blocked=total`、`legacyWrites=0`、`sends=0`）、治理水位、只读写入指纹、`previousRoot/rolledBackAt/rolledBackTo`。
- `src/cutover/fingerprint.js`：`computeWriteFingerprintSync(root)` 统计所有用户表行数 + `data/revocations.jsonl` 存在/大小/水位/校验和；`sameWriteFingerprint` 用于回滚前确认活动根未被写入。
- `src/cutover/backup-authority.js`：
  - `collectBackupAuthority` 在快照写屏障内生成 `manifest.authority`：存储版本、单写者/双写策略、切换记录、主/年库 schema 水位、minReader、`dataClasses`（memory/learning/governance/sources/identity 各表计数）、独立撤权日志摘要与 `watermark`（`journalLastSeq`、`revocationsSeq`、`pendingProjections`）。数据库撤权记录必须被独立日志逐条覆盖；日志缺段、重复 operationId、seq 不连续或未包含在备份条目时拒绝生成授权清单。
  - `validateBackupAuthority` / `validateAuthority`：严格校验版本、切换状态与 schema 上限、数据类别与表数、日志条目 checksum/size 一致、撤权与水位关系；manifest v1 不允许携带 authority。
  - `restoreGovernancePlan({manifest,revocationsPath})`：创建恢复目标前的恢复门。memory-v1 或带水位备份缺独立日志 → `GOVERNANCE_LOG_REQUIRED`；日志缺失/损坏/缺段/重复 operationId/低于备份水位 → `REVOCATIONS_MISSING|REVOCATIONS_INVALID|REVOCATIONS_STALE`；legacy v1 无日志保持 `requireGovernance=false` v1 标记兼容。
  - `summarizeAuthority`：管理面安全摘要，不含路径/校验和/正文。
- `src/cutover/control-plane.js`：控制面路径解析（默认 `<root>/.cutover-control`）、pointer 校验与原子写（revision CAS 基础）、cutover/restore operationId 摘要与幂等记录（`checkOperationSync` / `recordOperationSync`，上限 500 条；同 operationId 不同摘要冲突，重复同摘要返回原结果 `idempotent:true`）。
- `src/cutover/management.js`：`collectManagementSnapshot` 只读汇总：
  - `activeRoot` / 控制面 revision 与切换状态；
  - `storage.storageVersion`、`migration` 状态、`entries`（`mem_objects` 条目版本/basis/supportSets，按条目上限截断；只给元数据不返回正文）；
  - `restore` 门（`gate.readsAllowed/outboundAllowed`、`governanceComplete`、marker/journal 摘要）；
  - `signals`（活动根可读、数据库可读、governance、outbound 默认关闭等）；
  - `features`（memory-v1、legacy-write、single-writer、cutover-control、revocations-journal、restore-governance、restore-http 等能力/默认值）；
  - `backup`（调用现有 `backupManager.status()` 的异步结果，降级为错误码）；
  - `degraded`（稳定错误码，如 `ACTIVE_DATABASE_MISSING`），缺失/不一致时不伪造正常。所有输出不含路徑、秘密、正文。
- `src/cutover/service.js`：`CutoverService` 串行任务队列（所有写操作排队，避免并发切换/恢复）：
  - `status()`、`previewMigration(input)`（需要注入 provider）；
  - `cutover({targetRoot,expectedRevision,operationId,maintenance,migration})`：要求维护窗口（`{confirmed:true,writersStopped:true,writerFence}`）、迁移计数一致且 `legacyWrites=0/sends=0`；校验目标为新根（不与源/控制面重叠，源根无 cutover state 且恢复治理 complete，目标 schema 17 且记忆/撤权表完整，目标日志覆盖数据库且无 pending 投影），写目标 `cutover-state.json` 并记录指纹，再用 pointer revision CAS 切换活动根；
  - `rollback({expectedRevision,operationId,maintenance,confirmOldRootGoverned})`：仅当活动根写入指纹未变、旧根仍无切换状态且治理完成时允许；否则 `CUTOVER_ROLLBACK_DIRTY`/冲突并保留新根；成功后写 `rolled-back` 状态并 CAS 回旧根；
  - `backupNow({operationId,confirm})`：复用现有 `backupManager.request({kind:"manual"})`；
  - `validateRestoreUpload({resourceId})`：复用现有 manager 的验证；
  - `restoreToNewTarget({backupDir,targetRoot,revocationsPath,operationId,maintenance})`：只读备份、只写新目标；目标已存在时仅允许恢复同一 pending v2 marker 的续跑；调用 `restoreBackup`（治理门在内部先于创建目标）和 `applyRestoreGovernance`，治理失败返回 `RESTORE_GOVERNANCE_PENDING` 且不切换活动根；成功后仍 `outboundAllowed=false`、`outboundDefaultDisabled=true`、`activeRootChanged=false`。
  - 操作记录按 operationId 幂等（同请求重放不重复执行；不同请求同 operationId 冲突）。
- `src/server/cutover-routes.js`：管理面 HTTP 适配器，风格对齐 `src/server/bridge-routes.js`：
  - 纯路由 `routeCutoverApi(service,{method,pathname,body})`，前缀 `/api/cutover`；
  - 支持 `GET /api/cutover/status`、`GET|POST /api/cutover/backup`、`POST /api/cutover/preview-migration`、`POST /api/cutover/switch`、`POST /api/cutover/rollback`、`POST /api/cutover/backup/validate`、`POST /api/cutover/restore`；未知路径 404、非法方法 405、稳定错误映射（403/409/503/500/400）。
  - `createCutoverRoutes({service,authorize,readJsonBody,sendJson,maxBodyBytes})` 复用既有 Bearer/Host/Origin 授权回调；未传 authorize 直接拒绝创建。HTTP 恢复默认关闭，只有 `service.httpRestoreEnabled===true` 才开放，否则 403 `RESTORE_HTTP_DISABLED`。限制 JSON body 大小（默认 128 KiB），只接受 application/json。
  - 未自动挂入 `src/index.js` / `src/server.js`（写权限外）。

## 既有文件改动

- `src/storage/backup.js`：`createBackup` 在写屏障内收集 `collectBackupAuthority` 并将 manifest 升为 v2（保留 v1 读取兼容）；失败则不写出备份。`validateManifest` 调用 `validateBackupAuthority`；`restoreBackup` 创建目标目录前调用 `restoreGovernancePlan`（缺段/旧日志/重复 operationId 拒绝），恢复后依旧生成 pending marker 并交给现有治理重放。恢复只写新目标，不覆盖现有根。
- `src/hub/restore-governance.js`：在治理重放成功/失败时持久化 `backupWatermark`（来自 marker/备份水位），检查外部日志水位不低于该值；重复 operationId、旧日志、缺段保持 pending 并关闭读写门；治理完成后仍 `outboundDisabled=true`。
- `src/storage/backup-manager.js`：在快照/验证摘要中增加 `authority: summarizeAuthority(manifest.authority)` 安全摘要（不暴露路径/校验和/正文）；调度、三线轮转与演练逻辑未重写。

## 恢复与治理门

1. 备份阶段：任何撤权行必须被独立 `data/revocations.jsonl` 覆盖；清单记录日志 checksum/size、水位与待投影数。
2. 校验阶段：`validateBackup` 严格校验 authority 与条目一致性；管理面/恢复入口只信任通过校验的 manifest。
3. 恢复阶段：`restoreGovernancePlan` 在创建新目标前拒绝缺日志、缺段、重复 operationId、旧水位；随后 `applyRestoreGovernance` 重放并完成跨模块投影，失败写 pending marker。
4. 门控：v1/v2 pending → 读写都关；v2 complete → 读取可用但外发默认关闭（`outboundDisabled=true`），需管理员另行授权，不由恢复自动开启。
5. `restoreToNewTarget` 从不切活动根；切换活动根必须走显式 `cutover`（维护窗口 + 迁移计数 + CAS）或回滚流程。

## 定向测试

`test/clotho-12-cutover.test.js`（临时根 + 合成数据，无网络/真实账号）：

- 备份清单记录新权威类别与撤权水位；恢复拒绝缺段/旧日志/重复 operationId，完成后仍默认禁发；
- 旧格式兼容：无撤权日志的 legacy 备份仍可用 v1 标记恢复；有日志却未入清单则拒绝；
- 切换：维护/迁移/CAS/治理失败保留旧活动根；成功后双写禁止且状态提供条目版本与依据；切换后备份记录 `memory-v1` 与 cutover 水位；
- 回滚：活动根发生写入时拒绝并保留新根；无写入时回滚旧根；未知/缺省降级；
- 恢复入口：只写新目标、校验独立日志、重复 operationId 幂等且不切换活动根；
- 管理面路由：复用授权、默认关闭 HTTP 恢复、未知路径与非法方法稳定报错。

运行结果：`node --test /home/kerze/bot/qqbot_kerzeftu/test/clotho-12-cutover.test.js` → **6 tests / 6 pass / 0 fail，exit 0**；相关源文件 `node --check` 全部通过。

## 已知限制与集成注意

- 新模块未接入 `src/index.js` / `src/server.js` / `src/console` / SQLite 迁移注册：需要主流程在显式启用时创建 `CutoverService` 并注入 `backupManager`、迁移 preview provider、`httpRestoreEnabled`（默认 false），并用既有授权中间件挂载 `createCutoverRoutes`。
- 备份 manifest v2 依赖主库 schema 17 与现有迁移；新增 schema 迁移时必须同步更新 `constants.js` 的 `AUTHORITY_MAX_READABLE_SCHEMA_VERSION` 与数据类别，否则会拒绝生成/读取备份（安全降级）。
- `collectBackupAuthority` 对未执行切换的根仍标记 `storageVersion="legacy"`（即使已存在记忆表），这是活动权威语义；切到 memory-v1 后清单记录 `cutover` 与 `memory-v1`。
- 治理日志版本 `GOVERNANCE_LOG_VERSION=2` 写入了清单格式；独立 revocations journal 本身保持连续 seq + 去重 operationId 的既有格式（`src/sources/journal.js` 未在本次写权限内）。
- 管理面 HTTP 恢复默认关闭；真实备份定时调度、上传接口、控制台页面接入和真实平台验证均为 unknown，不在本次定向测试证明范围内。
