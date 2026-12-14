# 05-PersonaStudio（角色工作室）

本阶段在现有 JSON 人格包与 [loader](../src/persona/loader.js) 之上增加“可审阅的字段草稿 → 审核 → 乐观锁发布 → 版本/回退/复制/导出”的本地服务层。它不提供 HTTP 路由或界面，不启动服务，不访问网络，不拼接外部模型。

## 边界与不变量

- **草稿与在线版本分离**：`persona_drafts` 保存字段草稿与审核状态；`persona_packages` 保存已发布的不可变人格包版本；`personas.active_package_rev` 只由发布/回退切换。草稿修改不会影响当前在线版本。
- **发布需要已批准草稿 + `expectedVersion`**：`expectedVersion` 是当前 `personas.active_package_rev`（新人格为 0）。版本过期、批准过期、草稿修订过期都返回 `status: 409`，在线版本不变。
- **未知项保持未知**：草稿初始字段全部为 `decision: "unknown"`、`origin: "missing"`、`value: null`，不补默认人格或默认行为值。只有 `decision: "accepted"` 的字段进入发布包；未接受字段在展示/差异中按未知处理，行为字段有效值显示 `unspecified`。
- **逐字段审阅**：每字段记录 `origin`（`explicit` / `inferred` / `missing` / `conflict` / `user`）、`refs`（素材引用与引文）、`uncertainty`、`locked`、`decision`（`pending` / `accepted` / `rejected` / `unknown`）与 `affects`。自动补丁不能覆盖已锁定字段；高不确定性推断可批量丢弃，手工字段不受影响。
- **框架控制字段不进入人格包**：`permissions`、`budget`、`scripts`、`bindings`、`memory`、`tools` 等禁止字段在 v2 校验中始终拒绝。工具权限、预算、身份归属、来源/权限校验仍由框架其他模块控制。
- **不改变默认人格**：`personas/fallback/xi.json`、`default-persona.js`、默认汐/Alice 内容与选择逻辑未改动；现有 v1 人格包继续可用。
- **无外发**：本层代码没有网络/模型/OneBot 调用；关闭能力门或操作草稿时不产生外发。
- **复制不带绑定/记忆/草稿/运行数据**：`copyPersona` 只复制当前已发布人格包定义，生成新 `personaId`、新 `packageId` 与修订 1；不复制账号绑定、会话路由、草稿、素材、记忆或演化数据。

## 人格包格式（schemaVersion 2）

定义与校验集中在 `src/persona/studio/package-format.js`：

```json
{
  "schemaVersion": 2,
  "packageId": "my-persona-v1",
  "revision": 1,
  "language": "zh",
  "displayName": "汐",
  "sections": {
    "identity": "身份/背景",
    "character": "性格",
    "voice": "说话方式",
    "interaction": "互动方式",
    "examples": ["语气示例"]
  },
  "behavior": {
    "initiative": "medium",
    "interestParticipation": "medium",
    "smallGroupParticipation": "low",
    "largeGroupParticipation": "low",
    "humor": "high",
    "expressiveness": "medium",
    "likeAffinity": "medium"
  },
  "preferences": ["偏好"],
  "opinions": ["观点"],
  "firstContactTemplates": ["你好"],
  "goodnightTemplates": ["晚安"]
}
```

- `sections` 至少包含一个非空正文段（`identity` / `character` / `voice` / `interaction` 之一）。
- `behavior` 七维可选；缺失或 `unspecified` 在编译时写为 `unspecified`，不以默认档位补齐。
- `language` 可空；未知时写 `null`。
- `preferences` / `opinions` / `firstContactTemplates` / `goodnightTemplates` 为可选旧字段兼容，未设置时不强行写入。
- v2 未识别字段默认忽略并记录 warning；草稿/发布编译使用 `strictUnknown: true` 防止未识别字段被静默带入包。
- `package-format.js` 还提供 `detectPackageVersion`、`v2ToLegacyFields`、`prepareImportedPackage`、`compileDraftFields`、`diffDraftFields`、`changedDraftFields`、`contentDigest`、`effectiveFieldValue`、`validateManagerOverrides` 等纯函数。

### loader 兼容

`loadPersonaSnapshot` 行为保持：每轮开始生成冻结快照；`persona.package` 指向 v2 包时校验后按与 v1 相同结构组装 `name` / `systemPrompt` / 偏好等，并额外附带只读 `studio` 元数据（`schemaVersion`、`packageId`、`revision`、`language`、`sections`、`behavior`、`warnings`）。v1 包的 `studio` 为 `null`。未知字段警告通过 `warn` 回调上报（不包含人格正文）。含禁止字段或非法结构的包按原逻辑回退内置默认汐并给出 warning。内置默认汐快照的 `studio` 为 `null`。

## SQLite 表（幂等创建）

`schema.js` 的 `ensureStudioSchema` 在服务构造时执行 `CREATE TABLE IF NOT EXISTS`，本阶段未修改 `src/storage/sqlite.js` 的迁移注册表：

- `persona_drafts`：`id`、`persona_id`（新人格为 NULL）、`base_rev`、`draft_rev`、`state`（`draft` / `approved` / `published`）、`fields_json`、`materials_ref`、时间戳。
- `persona_draft_materials`：草稿素材（`text` / `dialogue` / `example` / `package`），供引用校验。
- `persona_draft_approvals`：每次批准对应 `(draft_id, draft_rev, content_hash, approved_at)`，用于发布时核对“批准未被新编辑替换”。
- `persona_packages`：`(persona_id, rev)` 主键、`package_id`、`schema_version`、`body_json`、`content_hash`、`created_at`；发布后的版本不可变。
- 依赖 T00 的 `personas`、`account_bindings`、`platform_accounts`、`session_routes` 等表；服务构造时调用 `ensureOwnershipSchema`。

正式接线时应并入下一号迁移并保留相同表名/约束；当前依赖服务构造时的幂等建表。

## 草稿服务（`PersonaDraftService`）

构造：`new PersonaDraftService(storage, { now })`，`storage` 需为已初始化的 SqliteStorage（提供 `main`、`withWriteBarrier`、`transaction`）。

| 方法 | 说明 |
| --- | --- |
| `createDraft({ id?, personaId?, baseRev?, materials?, fields?, packageId? })` | 新建草稿。不传 `personaId` 为新人格草稿，初始字段全未知。传 `personaId` 且该人格已有已发布包时以该包为基线填充字段（已发布值视为已接受且锁定）；人格尚无包时应显式传 `baseRev: 0`，否则拒绝。默认素材 id 为 `m1`、`m2`…；返回 `{ draft, draftRev, state, fields, ... }` 形状。 |
| `getDraft(id)` / `listDrafts({ personaId }?)` | 读取草稿及字段。 |
| `getDraftMaterials(id)` | 读取素材列表。 |
| `updateDraft(id, { expectedRev, edits })` | 乐观锁更新。`edits[].action` 为 `accept` / `reject` / `unknown` / `edit`；`edit` 必须提供非空值，默认 `origin: "user"`、`decision: "pending"`、`locked: true`。任何会改变字段或状态的编辑都会把 `state` 重置为 `draft` 并递增 `draft_rev`。`expectedRev` 不匹配返回 409 `DRAFT_VERSION_CONFLICT`。 |
| `submitAutoPatches(id, { expectedRev, patches })` | 提交推断补丁；跳过已锁定字段（返回 `skipped`），默认 `origin: "inferred"`、`decision: "pending"`。 |
| `discardHighUncertainty(id, { expectedRev })` | 丢弃 `origin: "inferred"` 且 `uncertainty.level: "high"` 的字段，将其恢复为未知（`missing`）；返回 `removedPaths`。 |
| `approveDraft(id, { expectedRev })` | 校验字段、素材引用与编译结果；写入批准记录（`contentHash = contentDigest(fields)`），`state: "approved"`。草稿未变化且已批准时可幂等返回。 |
| `getApproval(id, draftRev)` | 读取指定草稿修订的批准记录。 |

所有服务方法返回统一结果对象（`result.js`）：成功 `{ ok: true, value }`；失败 `{ ok: false, code, message, retryable }`，冲突类错误额外带 `status: 409`。

## 发布服务（`PersonaPublishService`，`src/persona/publish-service.js`）

构造：`new PersonaPublishService(storage, { now, personaService?, snapshotService? })`。`personaService` 用于新人格注册（T00 的 `PersonaService`），`snapshotService` 可选用于发布后清理快照缓存。

- `publish({ draftId, expectedVersion, expectedDraftRev? })`：
  - 新人格草稿要求 `expectedVersion === 0`，否则 409 `PERSONA_VERSION_CONFLICT`；通过 T00 `PersonaService.createPersona` 注册人格，再在同一写屏障/事务内写入修订 1 并把草稿标记为 `published`。
  - 已有人格草稿要求草稿 `state === "approved"` 且存在与当前 `draft_rev` 匹配的批准记录（否则 409 `APPROVAL_STALE`），`expectedVersion` 必须等于当前 `active_package_rev`（否则 409 `PERSONA_VERSION_CONFLICT`），`expectedDraftRev` 若提供也必须匹配（否则 409 `DRAFT_VERSION_CONFLICT`）。
  - 编译时使用 `strictUnknown: true` 的 v2 校验；成功写入新 `rev = active_package_rev + 1`，更新活跃版本，标记草稿 `published`，返回新版本、`previousVersion`、`approvalHash`、`displayName`、`affectedAccounts`（当前 `account_bindings.valid_to IS NULL` 的账号列表）等。
  - 草稿发布后不可重放：再次发布返回 409 `APPROVAL_STALE`，版本不变。
- `restoreVersion(personaId, { sourceRev, expectedVersion })`：以历史修订为新内容生成 `active_package_rev + 1` 新修订，不覆盖历史；`expectedVersion` 过期返回 409 `PERSONA_VERSION_CONFLICT`；`sourceRev` 不存在返回 `PERSONA_PACKAGE_NOT_FOUND`。
- `copyPersona(sourcePersonaId, { displayName? })`：只读取源人格当前活跃已发布包，剥离运行时字段/未知字段后以新 `personaId`、新 `packageId`（`<源 packageId>-copy-<8位hex>`）注册新人格与修订 1；不复制草稿、素材、绑定、路由、记忆、演化数据。已归档人格不可复制。
- `exportPackage(personaId, { rev? })`：导出当前或指定修订的人格包与元信息（`personaId`、`packageRev`、`packageId`、`package` 等），不含绑定/草稿/素材/记忆/权限/预算/工具等。
- `listPackages(personaId)`：列出全部版本摘要与活跃版本。

错误码包含 `INVALID_PUBLISH`、`DRAFT_NOT_FOUND`、`DRAFT_CORRUPT`、`APPROVAL_STALE`、`DRAFT_VERSION_CONFLICT`、`PERSONA_VERSION_CONFLICT`、`PERSONA_NOT_FOUND`、`PERSONA_UNAVAILABLE`、`PERSONA_PACKAGE_NOT_FOUND`、`PERSONA_PACKAGE_INVALID` 等。

## 快照与倾向（`PersonaSnapshotService` / `tendencies.js`）

`new PersonaSnapshotService(storage, { now, evolutionService? })`：

- `current(personaId, { packageRev?, managerOverrides?, gates? })` 读取已发布版本并返回冻结快照，包含包字段、`systemPrompt`、`fieldDigest`、`contentHash`、`tendencies`、`evolution` 等；不写库，不调用网络。
- `tendencies`：按七维行为字段计算 `{ source, value, base, weight, gateOpen }`。基础档位 `low=0.25`、`medium=0.5`、`high=0.75`；未知/`unspecified` 的 `base=null`、`source="unspecified"`、`weight=0`。`gates` 默认全部关闭；能力门关闭时 `weight` 恒为 0。
- `managerOverrides` 只允许 `behavior.*` 七维键且值为合法档位，否则返回 `INVALID_MANAGER_OVERRIDE`；覆盖只影响快照倾向（`source: "manager"`），不改写人格包正文、身份或历史版本。
- `evolution`：未注入 `evolutionService` 时为 `{ available: false, reason: "not-configured" }`；注入后只读调用其 `current(personaId, String(packageRev))`，成功时附带 traits，失败/关闭时降级为 `available: false` 及原因，快照仍可用。演化数据本次未写入、未触发结算。

## 测试

- 文件：`test/clotho-05-persona-studio.test.js`
- 用例（5 项）：
  1. 未知项保持未知、字段 diff 只标真实变化、锁定字段不被自动补丁覆盖、高不确定性推断可丢弃、编译只输出已接受字段，v2 禁止框架字段。
  2. 发布需批准与 `expectedVersion`；草稿未批准/旧版本/草稿修订过期/批准后编辑/重放均返回 409，在线版本与历史版本不变；新修订内容正确且历史可读。
  3. 新人格发布、绑定账号反馈、`restoreVersion` 生成新修订且不覆盖历史、复制不带绑定/草稿/素材/路由、导出不含禁止内容。
  4. manager 覆盖只允许行为倾向且不改包正文；能力门关闭权重为 0；全程 `fetch` 计数为 0；可选演化缺失/失败时降级。
  5. loader 兼容 v2 与 v1 包、未知字段 warning、禁止字段/非法版本回退默认汐、默认人格内容未改。

运行（真实结果见 `T05/self-test.md`）：

```bash
node --test test/clotho-05-persona-studio.test.js
```

## 已知限制与后续接线

- 本阶段未修改 `src/index.js`、HTTP 路由/API/前端和 `src/storage/sqlite.js` 迁移注册表；T00/T01/T04 服务未在入口统一构造，缺失接线留给后续阶段。
- 快照/倾向与演化只提供只读接口约定，未实现控制台的写操作、HTTP 鉴权路由、审批 UI 或真实“记住/应用”交互。
- 未与 T01 记忆存储、T04 画像、T06 演化结算做真实联调；演化接口以只读可选注入为限，真实行为未验证（unknown）。
- 未启动真实实例或验证配置加载路径的端到端行为；按既有规则，已运行实例需维护窗口重启才能采用新代码。
- 未运行 `npm test` / 全量测试 / 真实平台 / 网络测试；仅运行本任务定向测试与 `node --check`。
