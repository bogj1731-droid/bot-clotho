# Clotho 01-MemoryStore 实现说明（T01）

本文件记录附件 `01-MemoryStore` 在现有 bot-clotho 代码树中的实现边界、数据模型、读写语义与验收结果。

- 任务：T01｜锚点：A01｜角色：implementer
- 目标路径：`/home/kerze/bot/qqbot_kerzeftu`
- 本次只实现记忆存储层（记忆对象/修订、充分证据组、父子派生、边、画像字段映射、旧 ID 迁移、操作幂等与统一门面）。
- 未触碰真实账号、`data/`、`napcat/`、`.env`、凭据、付费服务、网络、生产实例；未启动服务；未运行全量测试或 `npm` 脚本。

## 1. 交付文件与边界

新增：

- `src/storage/migrations/017-memory-v1.js`：主库增量迁移（年库无结构变更）。
- `src/storage/memory-store-repository.js`：SQLite 仓库（事务内校验、写入、资格判断、容量与旧映射回查）。
- `src/memory-store/constants.js`：枚举、上限与常量。
- `src/memory-store/errors.js`：`MemoryStoreError`（带 `code`/`details`）。
- `src/memory-store/keys.js`：稳定不透明 ID、owner/scope 编码、受众包含/可读判断、规范 JSON 与摘要。
- `src/memory-store/access.js`：可信访问上下文解析（每次读写重新解析）。
- `src/memory-store/validation.js`：请求/proposal 规范化与校验。
- `src/memory-store/legacy.js`：旧 `store_memories` 的可重放迁移器。
- `src/memory-store/service.js`：统一读写门面 `MemoryStore` 与 `createMemoryStore`。
- `src/memory-store/index.js`：模块聚合导出。
- `test/clotho-01-memory.test.js`：定向测试（临时 SQLite + 合成数据）。
- `docs/CLOTHO-01-MEMORY.md`：本说明。

修改：

- `src/storage/sqlite.js`：引入并注册迁移 17（仅追加，不改旧迁移）。
- 既有 `src/store.js`、`src/storage/store-repository.js`、`src/sources/*`、`src/security/*` 未改动。旧 Store 读写路径保持原行为。

## 2. 数据模型（迁移 017）

迁移只在主库建表，年库保持原事件结构（`yearSql` 为 `SELECT 1;`）。所有表均带 `persona_id` 或通过对象/修订外键归属人格；未设置会放行历史数据的默认人格。

| 表 | 作用与关键约束 |
| --- | --- |
| `mem_objects` | 记忆对象：`id` 不透明主键，`persona_id`、`kind`（`claim/entity/anchor/edge/profile`）、`owner_key`、`scope_key`（受众上限）、`audience_json`、`head_rev`、`protected`/`protection_reason`。索引覆盖 `(persona_id, owner_key, kind)` 与 `(persona_id, scope_key, kind)`。 |
| `mem_revisions` | 修订：`(id, rev)` 主键；`value_json`、业务时态 `fact_state`（`reported/planned/occurred/cancelled`）、依据类别 `basis_kind`、重要度 1–10、事件时间、学习时间、适用区间、`disposition`、治理 `status`。触发器禁止改写修订身份与正文列；对象 `head_rev` 只能每次 +1。 |
| `mem_support_sets` | 充分证据组：`(id, rev, set_id)` 主键，`artifact_id` 唯一（三元组编码 `mem:<id>:<rev>:<setId>`），`audience_json`、`evidence_kind`、`locators_json`。定位只存来源键/版本/发言者引用/事件或单元引用/segment/引文范围，不复制原文。 |
| `mem_parents` | 父子派生：`(child_id, child_rev, set_id, parent_id, parent_rev)` 主键；父依赖属于某个证据组，索引 `(parent_id, parent_rev)`。 |
| `mem_edges` | 关系边：`(id, rev)` 主键，`persona_id`、`from_id`、`predicate`、`to_id`、`weight`（0–1）。索引 `(from_id, predicate)`、`(to_id, predicate)`，支持按目标反向取边并保留谓词与方向；写入时校验两端同人格。 |
| `mem_profile_fields` | 画像字段映射：`(persona_id, profile_kind, subject_key, context_key, field_key, scope_key)` 唯一映射到 `object_id`；`profile_kind` 四类（个人/成员/群组/印象），`field_category` 区分自述/观察/印象；通用上下文必须显式写 `common`。 |
| `mem_legacy_map` | 旧条目唯一处置：`(old_source, old_scope, old_id)` 唯一，`disposition` 为 `imported/held/blocked`，记录原因、人格与快照标识。 |
| `mem_legacy_targets` | 旧条目到新对象的全部目标（`map_id, object_id`），支持一个旧条目拆成多个新对象。 |
| `mem_write_ops` | 操作幂等记录：`op_id` 主键，输入摘要、结果、对象与修订号。 |
| `mem_revision_invalidations` | 项级失效主库投影（独立治理日志接入前的持久投影）：`operation_id`、`object_id`、`through_rev`、`mode`（`invalidate_current/wrong/withdrawn/forget`）。 |
| `mem_migration_state` | 旧记忆迁移快照标识与游标（换快照需重新核对）。 |

同时复用现有 `derived_sources(artifact_id, source_key, source_version)` 作为证据组到来源的有效性反查索引：证据组写入时同步登记 `kind='memory_revision_set'` 的派生产物行。

### 2.1 稳定 ID、owner 与 scope

- 稳定对象 ID 形如 `mem_<32位十六进制>`（随机 UUID 去横线），不编码 persona、owner、route、audience 或授权；授权永远来自每次传入的可信 `access` 与数据库中的受众列。
- `owner_key` 编码：`self`、`user:<id>`、`group:<id>`、`groupMember:<group>:<member>`；ID 段不允许冒号和空白（含冒号请自行编码或使用 groupMember 形式）。
- `scope_key` 是受众上限的规范编码（`scope:` + 规范化 JSON），不是授权凭据；支持组受众必须是对象受众上限的子集（写入时保守判定）。
- 受众语义与 `src/security/access.js` 对齐：`private` 按路由集合（含共享路由），`group` 按路由相等，`source_post` 按 `postKey` 相等，`public` 可读，`none` 不可读。

## 3. 统一读写门面

```js
import { SqliteStorage } from "../src/storage/sqlite.js";
import { MemoryStore } from "../src/memory-store/index.js";

const storage = new SqliteStorage(root);
await storage.init(); // 自动应用迁移 1..17
const memory = new MemoryStore(storage);

const access = {
  personaId: "persona-xi",
  routeId: "route-group-g1",
  purpose: "memory", // chat/recall/memory/media_prompt/admin_audit
  // 可选：sharedRouteIds、postKey、allowedOwnerKeys、allowedScopeKeys、readOnly/writeAllowed
};

await memory.apply(access, { opId, action, proposal, sourceSnapshot, expectedRev });
await memory.eligible(access, { ownerKeys, kind, asOf });
await memory.read(access, { id, asOf });
await memory.markInvalidation(access, { operationId, objectId, throughRev, mode, reason });
await memory.resolveLegacyId(access, { oldScope, oldId, oldSource });
await memory.previewLegacyMigration(options);
await memory.applyLegacyMigration(options);
```

### 3.1 访问上下文

`resolveAccess` 要求显式给出可信 `personaId` 与 `routeId`（或可解析的 `route`），`purpose` 必须在白名单内。缺失/非法会抛 `MemoryStoreError("ACCESS_INVALID", ...)`；不接受默认归到某个默认人格。写入口另要求 `writeAllowed !== false && readOnly !== true`，否则 `ACCESS_DENIED`。`eligible`/`read` 会过滤 `allowedOwnerKeys`/`allowedScopeKeys` 与受众可读性；跨人格读写返回空/`null` 或 `OBJECT_NOT_FOUND`。

### 3.2 写入 `apply`

请求字段：

- `opId`：必填幂等键。
- `action`：`create` 或 `revise`。
- `proposal.kind`：`claim/entity/anchor/edge/profile`；`proposal.ownerKey`、`proposal.audience`（create 必填；revise 不允许扩大或更换受众上限、kind、owner）。
- `proposal.value`：claim 至少含 `subjectRef`、`predicate`、`typedValue`、`speakerRef`（可选 `eventRef`）；其余 kind 必须可规范序列化。
- `proposal.factState`、`proposal.basisKind`（`self_statement/reported_by_other/observation/own_delivered/manual/legacy_unknown`），可选 `importance`、`occurredFrom/To`、`learnedAt`、`validFrom/To`、`lastConfirmedAt`、`protected`、`protectionReason`。
- `proposal.supportSets[]`：`{ setId, evidenceKind, audience?, locators[], parents? }`；每个 locator 至少含 `sourceKey`，可带 `sourceVersion`、`speakerRef`、`eventRef/unitRef`、`segmentIndex`、`quoteRange`。`parents` 为 `{parentId, parentRev}`，属于该 set。
- `proposal.dispositionOfOld`：修订旧版本时的原因，默认 `changed`，可选 `wrong/withdrawn`。
- `proposal.edge`（kind=edge）：`{ fromId, predicate, toId, weight? }`；`proposal.profile`（kind=profile）：`{ profileKind, subjectKey, contextKey, fieldKey, fieldCategory? }`。
- `sourceSnapshot`：`{ sources: [{ key, version }] }`。有证据组时必填；证据组中每个叶子来源必须出现在快照里，且快照版本、当前 `source_status` 版本、来源状态（仅 `active`）与来源受众上限全部一致。任何一项不满足返回 `stale`（`SOURCE_SNAPSHOT_MISSING/SOURCE_VERSION_MISMATCH/SOURCE_NOT_ACTIVE/SOURCE_VERSION_STALE` 等）。
- `expectedEpochs`：数组或对象 `{scopeKey, epoch}`；与 `learning_epochs.scope_key` 当前 epoch 比较（缺省为 0），不匹配返回 `held` + `EPOCH_MISMATCH`。
- `expectedRev`：`revise` 必填；必须等于对象当前 `head_rev`，否则返回 `stale` + `VERSION_CONFLICT`。
- `maxPerScope`：可选正整数。写入前按同 persona/owner/scope 的含内容长期事实（非 edge、confirmed、当前 active 修订）计数；超限时淘汰未被保护、重要度最低且最久未确认的项（标记 `disposition='capacity_evicted'`、`status='blocked'`）。可淘汰项不足则返回 `held` + `CAPACITY_FULL` 且整笔回滚。

返回结果：

- `applied`：`{ outcome: "applied", id, rev, status, kind, ownerKey, scopeKey }`。
- `duplicate`：同 `opId`、同输入摘要且原结果为 `applied` 时返回 `{ outcome: "duplicate", id, rev, reason: "DUPLICATE", original }`，版本只增一次。
- `stale` / `held`：按原结果记录并重放；`stale` 含 `reason`（`VERSION_CONFLICT`、`SOURCE_*`、`PARENT_STALE`）与必要时 `rev`；`held` 含 `CAPACITY_FULL`/`EPOCH_MISMATCH` 等。
- 同 `opId` 但输入摘要不同抛 `OP_CONFLICT`。
- 其余校验失败抛 `MemoryStoreError`：`INVALID_REQUEST`、`OBJECT_NOT_FOUND`、`OBJECT_EXISTS`、`INVALID_PARENT`、`ARTIFACT_CONFLICT`、`PROFILE_FIELD_CONFLICT`、`ACCESS_DENIED`、`STORAGE_NOT_READY`。

实现语义：

- 每次 apply 在 `storage.withWriteBarrier` + 同步 SQLite 事务内完成；幂等键检查、版本检查、来源/授权/epoch 校验、对象/修订/证据组/父依赖/边/画像字段写入、操作结果留档同事务提交。
- 修订只追加，绝不原地改正文：`value_json` 等列更新会被 `MEM_REVISION_IMMUTABLE` 触发器拒绝；对象 `head_rev` 更新带 `WHERE id=? AND persona_id=? AND head_rev=?` CAS，并以触发器保证每次只 +1。
- 证据组写入时要求：对象受众上限包含组受众；每个 locator 的来源有效且版本匹配；父依赖同人格、父修订已提交、父受众覆盖该组、父状态当前可用且递归有效；父依赖图成环抛 `INVALID_PARENT`。没有任何证据组的对象可写入但治理状态为 `candidate`（不出现在普通 eligible）；受撤权/失效水位阻断的内容不会进入候选明文。
- `claimed` 旧值不因新修订而删除；被取代的旧修订 disposition 改为 `changed/wrong/withdrawn`，历史资格按规则处理。

### 3.3 读取 `eligible` / `read`

`eligible(access, { ownerKeys?, kind?, asOf? })`：

- 先按对象人格、owner/scope 白名单与 `asOf` 取元数据，再对每个对象判断资格；`eligible` 不返回正文 `value`。
- 当前模式只取 `head_rev`、`status=confirmed`、`disposition=active`、适用区间覆盖当前时间、无覆盖该修订的失效标记，且至少存在一个完整有效证据组。
- `asOf` 历史模式取 `rev <= head_rev` 中从新到旧第一个带有效证据组的修订（允许 `changed` 旧修订，不允许 `wrong/withdrawn/forget` 标记覆盖的修订），用于回答“当时”的问题；不会因为当前证据失效而把失效的旧版本复活为当前值。
- 一个证据组只有“全部叶子来源有效且当前/快照版本匹配、来源受众与组受众都不超过访问上下文、父依赖递归有效”才算可用；多个完整组是独立备选，不混合两个残缺组。当前实现按 `set_id` 字典序选择第一个完整组返回 `supportSet`。
- 返回项形如：`{ id, rev, kind, ownerKey, scopeKey, status, factState, importance, disposition, protected, supportSet: { setId, artifactId, audience, evidenceKind, locators, parents, sourceSnapshot }, parentRefs, sourceSnapshot }`；`sourceSnapshot` 合并所选组与递归父修订的叶子来源键/版本，供发送前复查。

`read(access, { id, asOf? })`：先做同样资格判断；通过后返回 `{ ...eligibleMeta, value }`；不存在、不可读或证据不充分均返回 `null`。

`value` 是写入时 `proposal.value` 的规范 JSON 反序列化结果；业务字段（`fact_state`、`basis_kind`、重要度、时间区间）保留在修订与返回元数据/数据库列中（`eligible`/`read` 元数据只含上列字段；`basisKind`/`learnedAt` 等可直接查 `mem_revisions`）。

### 3.4 项级失效投影 `markInvalidation`

`markInvalidation(access, { operationId, objectId, throughRev, mode, reason? })`：

- 同一 `operationId` 重放且对象/`throughRev`/模式相同返回 `duplicate`；同键异内容抛 `OP_CONFLICT`。
- `throughRev` 不能超过对象当前 `head_rev`；对象必须属于当前人格。
- 模式：`invalidate_current` 关闭 `<= throughRev` 修订的当前值资格但保留历史（`asOf`）可见；`wrong` 关闭当前与历史；`withdrawn`/`forget` 同样在资格判断中排除覆盖修订（更完整的忘记水位与重学阻断由后续 04 任务接入）。
- 该表是主库投影；独立治理日志（`revocations.jsonl`）的解析与恢复投影接入不在 T01 写范围，留待 04/12 任务。

### 3.5 旧 ID 回查与迁移

- `resolveLegacyId(access, { oldSource?, oldScope, oldId })`：返回 `{ mapId, disposition, reason, personaId, snapshotRef, targetIds }`；未映射返回 `null`；映射属于其他人格时返回 `null`；`held/blocked` 的 `targetIds` 为空。
- `previewLegacyMigration(options)` / `applyLegacyMigration(options)`：
  - `options`：`personaId`、`ownerKey`、`resolvePersona(record)`、`resolveOwner(record)`、`resolveAudience(record)`、`inspect(record)`、`snapshotRef`、`batchSize`（默认 100）。`inspect` 可返回 `{ mixed: true }`、`{ blocked: true|reason }` 或自定义拆分/目标计划。
  - 只读旧 `store_memories` 与已有 `memory_evidence`/`source_status`；不读写年库原文，不搬运附件/原始事件。
  - 分类顺序：`deleted`→`blocked:legacy_deleted`；`retracted_pending`→`blocked:legacy_retracted_pending`；人格未知→`held:persona_unknown`；owner/受众无法解析→对应 `held:*`；`inspect` 标记 `blocked`→`blocked:<原因>`（默认 `inspection_blocked`）、`mixed`→`held:mixed_item`；无证据→`held:no_evidence`；有 active 证据但版本/受众不匹配→`blocked:evidence_stale`；证据全部非 active→`blocked:evidence_revoked`；目标受众证据不充分→`held:evidence_not_sufficient`；其余为 `imported`。
  - 导入时保留旧文本、类型、重要性、learned_at、audience 作为范围上限；旧证据按“任一来源仍有效即支持”的旧语义映射为每来源一个独立单来源组（`legacy-1..N`），`evidenceKind='legacy_evidence'`，不伪造发言者；`factState='reported'`、`basisKind='legacy_unknown'`、`predicate='legacy_memory'`（value 内带 `legacy` 元信息）。`protected` 默认为 false。
  - 旧条目唯一处置；`imported` 可对应多个新对象（`mem_legacy_targets`）。重复 `apply` 全部计为 `alreadyMapped`，不新增对象；`preview` 不落库。
  - 设置 `snapshotRef` 后，后续换成不同 `snapshotRef` 的 `preview` 返回 `snapshotConflict=true`（继续展示原快照），`apply` 抛 `MIGRATION_SNAPSHOT_CHANGED` 要求重新核对增量/删除项。每批事务提交映射与对象；`batchSize` 控制批大小。
  - 报告字段：`oldRows`、`alreadyMapped`、`imported`、`held`、`blocked`、`newObjects`、`items`、`snapshotRef`，以及有冲突时的 `snapshotConflict`。`items[]` 含旧键/处置/原因/新对象 ID 等。

## 4. 关键语义与证据失效

- **不可就地改**：修订内容不可变；结束适用期/纠错/撤回/容量淘汰通过新修订、旧修订 disposition 变化或治理投影表达，均有审计轨迹。
- **充分证据组**：每组自身须全部有效；多组互为备选；不将两个不完整组拼接成“可用依据”。派生项父版本必须有效且当前可用，父失效会导致子项失去当前资格。
- **撤回/失效**：读取资格每次都从 `source_status`（状态/版本/受众）与当前快照比对；原消息撤回后，以其为依据的当前项不可读；旧修订可能仅保留为历史 `asOf` 读取（若 disposition 允许），不会自动变成当前值。
- **业务时态与治理分列**：`fact_state`（reported/planned/occurred/cancelled）与治理状态（candidate/confirmed/retracted_pending/blocked）分列；`disposition` 记录版本替换/纠错/撤回/淘汰原因。
- **容量**：容量只淘汰未保护的低重要度长期事实；保护项（如用户明确订正）不会被淘汰；全保护且超限返回 `CAPACITY_FULL`。
- **未实现/留待后续**：正文清理（忘记后的物理删除/脱敏）与“忘掉后重学阻断水位”的完整策略、失效治理日志跨文件重放与恢复投影属于后续任务；当前 `markInvalidation` 提供主库投影与读取过滤接口。

## 5. 兼容、安全与回滚

- 迁移 017 只做增量建表/触发器/索引，不改旧 `store_memories`、旧 `source_*`、旧 `learning_*` 表；旧 `Store`/`StoreRepository` 仍可读写（测试覆盖旧 `remember`/`memories`）。
- 年库不受影响：年库迁移 SQL 为 `SELECT 1;`；迁移测试断言年库无 `mem_*` 表；旧记忆迁移不触年库目录。
- 稳定 ID 不含授权信息；所有读写都用调用方显式可信 access 与数据库受众列重新判定；不读取/记录任何密钥、Cookie、真实账号或真实数据；测试全部使用临时 SQLite 与合成 ID/消息。
- 回滚：可移除迁移注册与代码引用后继续使用旧表结构；017 新增表不影响旧逻辑。未执行任何 DDL 破坏性变更或历史数据写入。

## 6. 验证记录

执行环境：Node 自带 `node:sqlite`（测试运行有 `ExperimentalWarning: SQLite is an experimental feature`，不影响通过）。所有临时库位于 `.harness/runs/clotho-development-v1.0/T01/tmp/`，测试结束自动清理；日志保存在 `.harness/runs/clotho-development-v1.0/T01/tmp/clotho-01-test.log`。

已执行的检查：

1. 语法检查（全部退出 0，无输出）：对 `test/clotho-01-memory.test.js`、`src/memory-store/legacy.js`、`service.js`、`index.js`、`src/storage/memory-store-repository.js`、`src/storage/migrations/017-memory-v1.js`、`src/storage/sqlite.js` 运行 `node --check`。
2. 定向测试：`node --test /home/kerze/bot/qqbot_kerzeftu/test/clotho-01-memory.test.js` → **8 tests / 8 pass / 0 fail，exit code 0**。

覆盖清单：

- 迁移注册（版本 17）、表/触发器、年库无 `mem_*` 表；
- G1 场景：对象/修订/证据组/父版本/边、稳定 ID 不含授权、受众与人格隔离、只读访问拒绝、正文不可变与 `head_rev` 步进、来源撤回后当前失效与历史只读、撤回幂等；
- V02：证据组备选、整组失效、独立新组恢复、CAS 过期 stale、成功操作幂等重放 `duplicate`、stale 重放、同键异内容 `OP_CONFLICT`、epoch 不匹配 hold；
- V01：旧记忆三条记录分类（imported/held/blocked）、preview 不落库、apply 落库并记录唯一处置、旧 ID 回查与人格隔离、重跑幂等、快照冲突、旧表与年库不变；
- 旧 Store 兼容读写；
- 项级失效投影幂等/冲突/历史与当前过滤；
- 容量上限淘汰、保护项、满额 hold；
- 父子派生：父证据撤回使子失效、派生成环拒绝。

未验证/未运行（不得声称已通过）：

- 未运行 `npm test`、`npm run check` 或任何全量测试；未运行其他任务/模块测试。
- 未验证真实 QQ/OneBot 平台事件、真实数据根、生产服务启动、Web/Bridge 集成、真实 LLM 行为。
- 未做 T00 身份服务联调（访问上下文按本模块约定显式传入 `personaId`/`routeId`/`purpose`）。
- 未接 CLI 迁移脚本与独立治理日志，见下节。

## 7. 已知限制与交接事项

1. `scripts/migrate-memory.js` CLI 未新增：`scripts/` 不在 T01 授权写范围内。迁移算法已以 `previewLegacyMigration` / `applyLegacyMigration` 提供；若需要命令行入口，由后续任务/主代理在授权范围内补一个薄封装（支持 `--root/--dry-run/--apply`，输出 imported/held/blocked 与对象/旧键计数）。
2. 独立治理日志（`RevocationJournal`/`src/sources/journal.js`、`src/sources/service.js` 恢复投影）未改动：`mem_revision_invalidations` 与 `markInvalidation` 已提供主库投影能力；完整项目级失效事件、恢复重放和旧来源/水位解析应由 04/12 任务按写范围接入。
3. 忘记后的正文清理、按来源删除原文字的持久化与“忘掉后重学阻断”完整水位策略留待 04；当前容量淘汰只标记 disposition/status，不物理删除正文。
4. 候选 `candidate` 的管理审计读取入口、画像/关系的完整服务流程、图遍历辅助、摘要/向量生成未在本任务实现（schema、键与存储已预留；见 02/03/04 任务）。
5. 容量上限由调用方通过 `maxPerScope` 传入；配置 `memory.maxPerKey` 的读取与接线不在 T01 范围。
6. 旧记忆迁移的人格/owner/受众映射需要明确解析回调；没有唯一归属的旧行会保持 `held`，不会默认归到默认人格。
7. 迁移/写入的并发边界目前是单进程 `SqliteStorage` 写屏障；跨进程并发与多数据根切换不在本任务范围。
