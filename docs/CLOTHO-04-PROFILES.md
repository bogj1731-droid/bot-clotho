# CLOTHO-04 · Profiles（场景画像）

本模块在现有 bot-clotho 中加入字段级、带来源与适用场景的画像层，替代旧 `user-understanding` 中“大段摘要”作为独立上下文写入者的路径。实现只使用现有 `SqliteStorage`、`SourceService` 与可选增量学习仓储；不读取真实账号、凭据或 `data/` 运行数据。

## 构成

- `src/profiles/schema.js`：幂等建表（计划迁移 017 的画像表；正式迁移注册待范围外接入），保留字段、修订账簿、证据、遗忘水位、失效水位、脏队列、重建作业与审计。
- `src/profiles/render.js`：按场景/查询/预算选择字段，带类别、独立证据数、过去时标记渲染。
- `src/memory/profile-service.js`：唯一画像写读服务。对外提供 `ingest`、`view`、`correct`、`history`、`rebuild`、`invalidateDerived`、`markRetraction`、`recordForget`、`forgetForUser`、`resetAll`、`artifactIdsFor`/`artifactIdsForSync`、`takeDirtyKeys`。
- `src/user-understanding.js`：可选接入 `profiles`/`profileService`。接入后保留旧调度、清理、来源失效与清除接口的兼容查询，但不再生成或注入旧的日/周大段摘要。

## 安全与语义

### 四类画像与适用场景

| 类别 | 主语 | 归属与场景 |
| --- | --- | --- |
| `personal` | `user:<id>` | 本人私有；仅本人身份可读，不因身份合并流向群 |
| `member` | `member:<groupId>:<userId>` | 该路由/群内成员；需要群路由与成员归属 |
| `group` | `group:<groupId>` | 群路由；仅该群可读 |
| `impression` | `user:<id>` 或 `group:<groupId>` | 只作主观印象/待确认判断，不伪装成本人陈述 |

每个字段都有 `context`（场景；空值表示通用）、`personaId` 与可适用场景。`view` 按当前 `access`、`scenario`、类别与预算过滤；跨受众、跨路由、无独立依据的字段不进入上下文或 `rendered`。

### 类别与依据

- `self_report`（本人陈述）：本人明确说出，一条有效来源即可；进入活动状态后可直接纠正。
- `observation`（观察）：基于可复核来源；需至少 2 个独立依据（`independentCount >= 2`），不能把同一来源的重复片段当独立依据。
- `impression`（主观印象）：更弱；显示为印象而非事实，证据不足时保持待确认，不猜测值。
- 群习惯（`group` 且字段键/标签含 `habit`/`习惯`）：除独立依据外还需至少 2 名不同成员（`actorCount >= 2`）。
- 证据无来源不得伪造；来源在写入与读取时都会校验路由与当前有效性。人工纠错可使用显式人工依据，并在来源撤回/重建后保留（见下）。

### 字段级修订、纠错、撤回与冲突

- 修订按字段和 `rev` 递增，`expectedRev` 不匹配返回 `{ outcome: "conflict", reason: "REVISION_MISMATCH" }`，不覆盖并发写入。
- `correct` 支持 `confirm`、`correct`/`change`、`wrong`、`retract`、`forget`、`misattributed`、`ambiguous` 等意图；旧版本作为账簿保留（`superseded`、`wrong`、`retracted`、`forgotten` 等），不删除原行。
- `retract`（本人撤回/纠错）立即把当前版本退出活动集合并阻断读取；`history` 仍可看到账簿，但 `view` 不返回；重建不会复活。
- `forget` 与 `forgetForUser` 立即断开读取、撤销证据并写入 `through_rev` 遗忘水位；水位阻止后续重建/来源重放把旧值复活。原版本与证据保留在账簿中，不做物理删除。
- 活动字段与相反证据冲突时转为 `pending_confirmation`（无值），等待本人确认；后续观察不能自动压过本人陈述。

### 失效水位与按需重建

- `invalidateDerived({ artifactIds, sourceKeys, routeIds })` 在来源撤回后登记墓碑、撤销相关证据，并将不再满足条件（或来源已失效）的字段挂起为待确认；不删除账簿，也不把未知来源当有效。
- `rebuild` 创建 `profile_rebuild_jobs`，按已消费的脏键、访问权限、字段修订、身份/权限版本、epoch（含 `__global__`）与遗忘水位校验后提交。源失效且无剩余合法依据时返回 `stale`，值置空并由 `view` 隐藏，不猜测补值。
- 人工纠错（`manual` 依据）和已确认的本人陈述在合法条件下可跨源失效/重建保留；重建不自动为它们编造来源。
- `recordForget`/`resetAll` 提升 epoch/遗忘水位；`resetAll` 只重置画像状态但同样保留旧版本账簿（不物理删库）。

### 来源与受众隔离

- `access` 必须带 `routeId`、`actor.identityId` 与读取/写入用途；写操作还需要显式写入用途。
- 私聊跨路由共享只允许显式 `sharedRouteIds`，且只对非群受众生效。来源 `sourceKey` 必须合法、当前有效且属于当前 route（或允许的共享私聊 route）；跨 route 直接拒绝并记审计。
- 群字段、成员字段与印象分别绑定所属路由/群；`view` 永远重新检查身份、权限版本、受众、场景和来源当前性，不信任缓存快照。

### 旧写入者停用与调度兼容

`UserUnderstanding` 新增可选构造参数 `profiles`（或 `profileService`）：

- `context(...)` 在画像模式下只读取当前 `access` 可见字段并返回画像块；不再读取旧 JSON 大段摘要作为回退。
- 调度器仍可启动/清理，但画像模式下 `_runTick` 只做清理，不调用 AI 生成日/周摘要；旧的调度/清理/来源失效方法保持调用兼容。
- `recordTurn` 仍可把原始输入注册为 `pipeline: "profile"` 的增量学习输入（若配置了 `learning`），但不写旧大段摘要状态。
- `invalidateDerived`、`artifactIdsFor`、`clearUser`、`resetAll` 委托画像服务；未注入画像服务时保留原有旧行为，避免破坏既有调用者。

## 接入状态与限制

- 本任务写入范围不包含 `src/index.js`、`src/storage/sqlite.js` 等集成文件：因此 **尚未在正式实例构造 `UserUnderstanding` 时注入 `ProfileService`，也尚未把剖面表迁移注册进正式迁移表**。当前能力是模块级完成并通过定向测试，不等于正式上线或已切换生产。
- 真实平台/NapCat/AI 接口未联调；没有读取 `data/`、凭据或真实账号；未启动服务、未运行全量测试、未做 git/npm 操作。
- 画像服务的 `rebuild.propose` 只接受调用方提供的内存候选，不会自行调用模型猜测；模型侧的候选产生与审核应在后续集成任务中接入。
- 新的迁移文件/编号只由本任务范围外的集成步骤注册；`ensureProfileSchema` 可在服务初始化时幂等补表，但不能替代正式迁移治理。

## 定向验证

测试文件：`test/clotho-04-profiles.test.js`（13 个定向测试）。覆盖四类画像与场景、本人陈述/观察/印象区分、无独立依据不猜测、字段级纠错与 CAS 冲突、本人改口、撤回、forget 水位、来源撤回后 stale 重建、人工纠错保留、观察与本人陈述冲突、来源/受众隔离、群习惯双人依据，以及 `UserUnderstanding` 画像模式的写入停用、上下文委托、失效清理与调度兼容。

已验证命令与实际结果见 `.harness/runs/clotho-development-v1.0/T04/self-test.md`。仅运行了自有定向测试与必要 `node --check`；未以子集冒充全量。
