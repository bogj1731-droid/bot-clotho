# Clotho 00-Identity 实现说明（T00）

本文件记录附件 `00-Identity` 在现有 bot-clotho 代码树中的实现边界、数据模型、服务 API、切换语义与验收结果。

- 任务：T00｜锚点：A00｜角色：implementer
- 目标路径：`/home/kerze/bot/qqbot_kerzeftu`
- 本次实现身份归属的最小可测试层：人格、平台账号、账号-人格版本化绑定、用户身份链接复用、群映射、会话路由与任务归属、受信上下文。
- 未触碰真实账号、`data/`、`napcat/`、`.env`、凭据、付费服务、网络、生产实例；未启动服务；未运行全量测试或 `npm` 脚本。

## 1. 交付文件与边界

新增：

- `src/identity/ownership-schema.js`：归属表结构、部分唯一索引与幂等建表入口。
- `src/identity/ownership-common.js`：字段校验、行形状转换、账号/绑定/群/路由/任务查询与取消 queued 工具。
- `src/identity/account-service.js`：平台账号与版本化绑定服务（含单事务换绑）。
- `src/identity/session-service.js`：会话路由归属、路由短期状态、群映射、任务归属与尝试/结算。
- `src/identity/context.js`：受信归属上下文解析（`IdentityContextService`）。
- `src/persona/identity-service.js`：人格服务（稳定 personaId、包版本、复制隔离、归档保护、归属快照）。
- `test/clotho-00-identity.test.js`：定向测试（8 个 `node:test` 用例，合成数据 + T00/tmp 临时 SQLite）。
- `docs/CLOTHO-00-IDENTITY.md`：本说明。

未修改（保持原语义）：`src/identity/service.js`、`src/identity/binding.js`、`src/core/keys.js`、`src/core/contracts.js`、`src/storage/sqlite.js`、迁移目录、旧配置与内部 `alice` 键。

## 2. 身份分层与路由分离

| 概念 | 实现 | 稳定键与边界 |
| --- | --- | --- |
| 人格 Persona | `PersonaService`，`personas` 表 | 稳定 `personaId`；包版本 `active_package_rev` 只增不减；改名/换包不换 ID；复制人格得到新 ID，不带关系、记忆与绑定。 |
| 平台账号 Account | `AccountService`，`platform_accounts` 表 | 唯一键 `(platform, namespace, native_id)`；连接实例、显示名、凭据引用不进入身份；换连接实例仍是同一账号，新号码是新账号。 |
| 绑定 Binding | `account_bindings` 表 | `(account_id, binding_rev)`；同一账号至多一个未结束区间（部分唯一索引）；切换人格生成新版本并关闭旧区间。 |
| 用户 User | 复用现有 `IdentityService` | 平台身份链接仍由旧服务管理；上下文只注入 `actorLinkId`、`identityId`、`identityRev`；合并不自动共享历史。 |
| 群 Group | `group_mappings` 表 | 唯一键 `(platform, namespace, native_id)`；需管理员确认；未映射时只用路由局部键，不按同名合并。 |
| 会话路由 Route | `session_routes`、`route_short_state` 表 | 路由键复用 `routeKey`：`[platform, namespace, botAccountId, conversationType, conversationId]`；不含人格、显示名、连接实例；同路由的输入/输出队列与短期状态独立。 |
| 归属上下文 Context | `IdentityContextService` | 宿主解析后注入的冻结对象，模型参数、昵称或旧任务不能据此推导新授权。 |

共享授权与身份归属分离：换绑只改变“这个账号当前用哪个人格”，不授予对旧人格历史/记忆的访问权；跨私聊共享仍由现有 `src/security/` 与后续记忆层显式授权决定。

## 3. 数据模型（惰性 Schema）

`ownership-schema.js` 导出 `ownershipMainSql` 与 `ensureOwnershipSchema(storage)`。因 T00 写范围不包含 `src/storage/sqlite.js` 与迁移目录，当前由各服务构造时执行幂等 `CREATE TABLE/INDEX IF NOT EXISTS`；**正式接线时须原样迁入下一号迁移并注册**。

| 表 | 作用与关键约束 |
| --- | --- |
| `personas` | `id` 主键、`display_name`、`active_package_rev >= 1`、`state`（`active/archived`）、时间戳。 |
| `platform_accounts` | `id` 主键；`platform/namespace/native_id` 唯一；`connection_instance_id` 可空；`display_name` 非身份。 |
| `account_bindings` | `(account_id, binding_rev)` 主键；`persona_id` 外键；`valid_from`/`valid_to`；`CHECK (valid_to IS NULL OR valid_to >= valid_from)`；部分唯一索引 `one_active_persona_per_account ON account_bindings(account_id) WHERE valid_to IS NULL`。 |
| `group_mappings` | `id` 主键；`platform/namespace/native_id` 唯一；`evidence`、`confirmed_by`、`route_id`、`rev`、`status`（`active/revoked`）。 |
| `session_routes` | `route_id` 主键；`platform/namespace/bot_account_id/conversation_type/conversation_id`；`account_id`、`binding_rev`、`persona_id`；`conversation_type` 限 `private/group/qzone_thread`。 |
| `route_short_state` | `route_id` 主键；`account_id`、`binding_rev`、`typing_json`、`short_history_json`、`updated_at`；换绑时按账号清除。 |
| `session_tasks` | `id` 主键；`account_id`、`route_id`、`binding_rev`、`persona_id`、`package_rev`、`purpose`、`identity_id`、`group_id`、`state`（`queued/in_flight/settled/cancelled`）、唯一 `attempt_id`、`outcome`、`outcome_json`。 |

所有平台/内部 ID 以字符串保存，数值 ID 不做隐式转换；前导零、命名空间与平台均原样保留。

## 4. 服务 API

### 4.1 PersonaService（`src/persona/identity-service.js`）

- `createPersona({ displayName, id? })`：显式 ID 冲突返回 `PERSONA_CONFLICT`。
- `copyPersona(sourcePersonaId, { displayName, id? })`：复制当前 `active_package_rev`，不复制绑定/关系/记忆。
- `updatePackage(personaId, { expectedRev, nextRev? })`：版本 CAS，冲突 `PERSONA_REV_CONFLICT`（`retryable: true`），非法版本 `INVALID_PACKAGE_REV`。
- `archivePersona(personaId, { expectedRev? })`：存在有效绑定时返回 `PERSONA_BOUND`；已归档时幂等。
- `getPersona`、`listPersonas`、`snapshotFor(accountId, bindingRev)`：快照含 `personaId/packageRev/accountId/bindingRev/displayName/personaState/active/validFrom/validTo` 并冻结。

### 4.2 AccountService（`src/identity/account-service.js`）

- `registerAccount({ id?, platform, namespace, nativeId, displayName?, connectionInstanceId? })`：同三元组幂等；显式 ID 与三元组冲突返回 `ACCOUNT_CONFLICT`。
- `setConnectionInstance(accountId, connectionInstanceId | null)`：只改连接实例，不改账号身份。
- `resolveAccountForRoute(route)`：先按 `accountId + platform/namespace` 查内部账号；兼容旧适配器传入平台原生 bot ID 时按 `platform/namespace/native_id` 回退。
- `switchBinding(accountId, expectedRev, nextPersonaId)`：见第 5 节。
- `getCurrentBinding(accountId)`（无绑定 `BINDING_REQUIRED`）、`getBinding(accountId, bindingRev)`（`BINDING_NOT_FOUND`）、`listBindings(accountId)`。
- `getAccount`、`listAccounts`。

### 4.3 SessionOwnershipService（`src/identity/session-service.js`）

- `bindRoute(route)`：把路由归属到账号当前有效绑定；`ACCOUNT_NOT_FOUND`、`BINDING_REQUIRED`、`ROUTE_ACCOUNT_CONFLICT`。
- `getRouteOwnership(route)`、`recordRouteState(route, { typing, shortHistory })`、`getRouteState(route)`（不存在时 `ok(null)`）。
- `confirmGroupMapping({ platform, namespace, nativeId, confirmedBy, evidence, groupId?, route? })`：证据/确认人必填；`route` 必须同平台同命名空间且为群聊，`route.conversationId === nativeId`，否则 `GROUP_REF_MISMATCH`；同 ID 幂等，冲突 `GROUP_CONFLICT`。
- `resolveGroup(route, { groupRef? })`：只在群聊使用；返回 `{ groupId, mapped, local, groupKey, mappingRev, routeId, platform, namespace, nativeId }`；未映射时 `groupKey = JSON.stringify(["route-local-group", platform, namespace, route.botAccountId, route.conversationId])`；`groupRef` 三元组不匹配返回 `GROUP_REF_MISMATCH`。
- `enqueueTask({ route, purpose?, identityId?, groupId? })`：创建 `queued` 任务，记录当时的 `bindingRev`、`personaId`、`packageRev`（人格当前包版本）。
- `beginAttempt(taskId, { attemptId? })`：`queued -> in_flight`；同 `attemptId` 幂等；已取消/已结算/冲突分别返回 `TASK_CANCELLED`、`TASK_SETTLED`、`ATTEMPT_CONFLICT`。
- `settleAttempt(taskId, { attemptId, outcome, receipt? })`：`outcome` 限 `sent/unknown/failed`；返回任务归属版本与 `currentBindingRev/currentPersonaId`、`idempotent`、`task`。同 `attemptId` 同 `outcome` 幂等；已结算为不同结果/尝试返回 `TASK_SETTLED`；已取消 `TASK_CANCELLED`；非 in-flight `TASK_NOT_IN_FLIGHT`；`attemptId` 不匹配 `ATTEMPT_MISMATCH`。
- `getTask(taskId)`、`listTasks({ accountId?, state? })`。

`unknown` 是一次终态结算，不提供自动重试或重新排队；是否重试由上层按真实回执另行决定，旧任务不能改写新绑定下的会话。

### 4.4 IdentityContextService（`src/identity/context.js`）

`resolve({ route, actorRef?, bindingRev?, packageRev?, purpose?, audienceRev?, sourceRefs?, groupRef? })`

返回 `ok` 值（整体冻结）：

`personaId`、`packageRev`、`accountId`、`bindingRev`、`bindingActive`、`actorLinkId`、`identityId`、`identityRev`、`groupId`、`groupKey`、`groupMapped`、`groupMappingRev`、`routeId`、`purpose`、`audienceRev`、`sourceRefs`（冻结数组）、`snapshot`。

- 未传 `bindingRev` 用当前有效绑定；传历史 `bindingRev` 用 `getBinding + snapshotFor` 复建旧任务归属。
- `packageRev` 可由宿主从任务记录显式传入以钉住旧任务包版本；未传时取 `snapshot.packageRev`。
- `actorRef` 经现有 `IdentityService.resolve` 转为 `linkId/identityId/identityVersion`；无发言者时三字段为 `null`。
- 群聊必解析群映射；无效输入 `INVALID_CONTEXT`/`INVALID_ROUTE`，群引用不匹配 `GROUP_REF_MISMATCH`。

## 5. 换绑语义

`switchBinding(accountId, expectedRev, nextPersonaId)` 在单个写事务内：

1. 校验账号存在、当前绑定版本等于 `expectedRev`（否则 `BINDING_CONFLICT`，HTTP 层映射 409 且可重试）、目标人格存在且 `active`。
2. 目标与当前人格相同：返回 `changed: false`，不新增版本、不取消任务。
3. 关闭旧区间（`valid_to = now`），开启 `binding_rev + 1` 新区间；若 `now` 早于当前 `valid_from` 返回 `BINDING_CLOCK_REGRESSION`，避免区间重叠。
4. 旧绑定下 `queued` 任务置为 `cancelled`（原因 `binding_switched`），清空该账号的 `route_short_state`，把 `session_routes` 改写为新版本/新人格。
5. 已 `in_flight` 任务保留旧 `bindingRev/personaId`，其真实回执仍按旧归属结算；不因换绑而重发。
6. 提交后新人格的首个会话不注入旧人格历史；换回旧人格也不重发此前取消的追问。

测试覆盖：换绑后 Q 看不到 P 的历史/状态，P 在另一账号 B2 上仍归属正常，旧在途回执属于 P，`unknown` 不自动重试。

## 6. 兼容语义与不变式

- 旧链接：`src/identity/service.js` 的 `linkId = identityKey([platform, namespace, externalId])`、双端绑定与显式私聊共享语义未改；定向测试用例“兼容：旧身份链接、双端绑定与显式共享语义保持不变”验证。
- 旧链接与内部键：未改名、未迁移、未删除；人格默认值与内部 `alice` 键不动。
- 路由键：复用 `src/core/keys.js` 的 `routeKey` 五元组；新增表只引用 `route_id` 字符串，不造第二套路由键。
- 不自动共享：`IdentityContextService` 不返回共享路由列表，也不授权历史读取；受众权限由现有 `security/access` 在读发前复查。
- 未绑定账号不默认任何人格；注册/解析只返回 `BINDING_REQUIRED`，不隐式绑定默认人格。
- 现有运行路径未调用新服务，因此默认关闭式增量、旧行为不变。

## 7. 验收与测试

- 语法检查（`node --check`）：7 个实现/测试文件全部通过，输出 `SYNTAX_OK`，退出码 0。
- 定向测试（`node --test test/clotho-00-identity.test.js`）：8 tests / 8 pass / 0 fail / 0 skipped，退出码 0（约 1.03s）。
- 用例覆盖：人格生命周期与复制隔离；平台账号唯一键/前导零/连接实例；绑定单有效区间/版本冲突/幂等/切回；换绑取消 queued、在途回执归 P、清路由状态、Q 不继承、B2 不受影响、unknown 不重试；群映射命名空间/平台依据/局部键/不跨群；受信上下文冻结/历史绑定/默认不共享；旧身份链接/双端绑定/显式共享兼容；重开持久化与惰性 schema 幂等。
- 未运行：`npm test`、`npm run check`、全量测试、真实 OneBot/NapCat/浏览器/账号联调；真实平台行为与凭据链路标记 `unknown`。
- 测试仅使用合成 ID、合成文本与 `.harness/runs/clotho-development-v1.0/T00/tmp` 下临时 SQLite。

## 8. 已知限制与后续接线

1. `ownership-schema.js` 当前为服务构造时惰性建表；需迁入下一号迁移并注册到 `src/storage/sqlite.js`（超出 T00 写范围），迁移后删除或保留幂等入口由主线决定。
2. 新服务尚未接入 `src/index.js`、`src/hub`、`src/engine` 或消息处理路径；身份上下文当前为可调用的最小层，不改变现有运行时。
3. 群映射的 `confirmedBy`/`evidence` 是调用方提供的受信确认数据；平台侧证据采集与管理员确认 UI 不在 T00 范围。
4. 人格包版本历史：`PersonaService` 只保存当前 `active_package_rev`；历史任务通过 `session_tasks.package_rev` 与 `IdentityContextService` 的显式 `packageRev` 钉住版本号，旧包内容的版本化解析由后续包/记忆阶段接入。
5. 跨会话共享、来源有效性、删撤回治理与记忆检索仍由现有/后续模块负责；T00 只保证归属不猜、不自动共享、不重发未知结果。
