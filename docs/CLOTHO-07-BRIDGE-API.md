# CLOTHO 07-BridgeAPI：标准契约 v1

本文件说明 `src/bridges/contract-v1/` 提供的桥接标准契约：标准事件、原顺序消息段、标准操作、能力声明与回执结果。它是**纯函数、可序列化的契约层**，不连接网络、不读写数据库、不启动服务，也不改变现有 NapCat/OneBot 适配边界和旧路由/幂等规则。

## 边界与兼容

- 旧入口 `src/bridges/contract.js`、`napcat.js`、`onebot11.js`、`registry.js` 与 `src/adapters/interaction-capabilities.js` 的原有导出/行为保持不变；NapCat 与 OneBot 11 的传输仍由现有 adapter 负责。
- `src/bridges/contract.js` 新增命名空间导出 `bridgeApiV1` 及部分标准入口的再导出；`src/bridges/standard-events.js`、`standard-operations.js` 为契约层稳定汇总入口。`registry.js`/`manager.js` 未改动，`contract-v1/` 不进入模块注册发现。
- 标准事件与标准操作只接受已知字段并深冻结，平台原始包（`raw`/`rawPayload` 等）不会被保留，也不会交给核心决策层；需要传递平台侧数据时只允许受限的不透明引用（`rawReference`、媒体 `reference`、游标、`requestRef`），拒绝 URL、`data:` 与路径/查询串。
- 平台原生 ID 与内部域分开：平台 ID 必须是字符串（数值/`BigInt` 不做隐式转换）；内部 `eventId`、`accountId`、`requestId`、`attemptId` 等使用字符串；需要跨域定位时使用 `qualifyNativeId`/`splitQualifiedId`（`bridge-id` 标签）与 `nativeAccountBindingKey`（`bridge-account` 标签）。旧 `dedupeKey` 路由仍以 `route`（含 bot 账号、会话、平台事件 ID）为权威。

## 模块

| 文件 | 职责 |
| --- | --- |
| `src/bridges/contract-v1/constants.js` | API 版本（1）、事件/消息段/操作/能力名/状态枚举与大小上限（正文 8000、消息段 40、转发消息 20、嵌套 2、reason 500） |
| `src/bridges/contract-v1/util.js` | `BridgeContractError`、类型断言、深冻结、受限不透明引用/安全文件名/MIME、回执 `actual` 的受限 JSON 清洗（拒绝 `raw`/`payload`/`token`/`cookie`/`flag`/`post_type` 等键） |
| `src/bridges/contract-v1/ids.js` | 字符串平台 ID、会话目标规范化、原生 ID 限定与拆分 |
| `src/bridges/contract-v1/segments.js` | 标准消息段规范化、能力映射、可外发校验、标准/旧消息段与纯文本互转 |
| `src/bridges/contract-v1/events.js` | 标准事件规范化、模块上报 admission、旧事件与标准事件互转、兼容去重键、回复引用判定 |
| `src/bridges/contract-v1/capabilities.js` | 能力声明、能力全集、能力交集、旧 profile 能力投影与实例可用性刷新 |
| `src/bridges/contract-v1/operations.js` | 标准操作请求、所需能力、操作结果回执、gateway 处置、回执幂等合并 |
| `src/bridges/contract-v1/index.js` | 契约层统一导出；`standard-events.js`/`standard-operations.js` 与 `contract.js` 的 `bridgeApiV1` 复用同一实现 |

## 标准事件

事件类型（`EVENT_KINDS`，9 种）：`message.received`、`message.sent`、`message.recalled`、`friend.request`、`friend.added`、`group.member`、`presence.typing`、`reaction`、`poke`。

- `eventId` 是内部事件 ID（非空字符串），`platformEventId` 是平台原生事件 ID（字符串或 `null`），`platformAccountId` 是原生 bot 账号 ID，`accountId` 是宿主内部账号 ID。`createStandardEvent` 覆盖 `apiVersion=1` 并只读取标准字段；未知/额外字段（如 `raw`）被丢弃，输出深冻结且可 JSON 往返。
- 分类约束：消息事件需要会话与 `messageId`；`message.recalled`、`reaction` 需要会话与目标消息；`group.member` 需要群会话、`target={type:"member",groupId,userId}` 与 `change`；`friend.*`、`poke` 目标是用户；非消息事件禁止携带内容消息段；`presence.typing` 的 `state` 为 `typing`/`paused`。
- 模块上报时 `eventId`/`accountId`/`receivedAt` 可为 `null`，由宿主 `admitStandardEvent(raw, registration, admission)` 补齐并校验：来源/实例标识不匹配抛 `BRIDGE_SOURCE_CONFLICT`，实例代不匹配抛 `BRIDGE_EPOCH_STALE`，账号无法绑定/冲突/不在允许清单抛 `BRIDGE_ACCOUNT_UNRESOLVED`/`BRIDGE_ACCOUNT_CONFLICT`，事件 ID 缺失或与宿主分配冲突抛 `BRIDGE_EVENT_ID_MISSING`/`BRIDGE_EVENT_ID_CONFLICT`，接收时间缺失抛 `BRIDGE_RECEIVED_AT_MISSING`。
- 旧事件转换 `legacyEventToStandardEvent` 与反向 `standardEventToLegacyEvent` 保持旧路由键、旧 `kind`/通知元数据与 `dedupeKey` 兼容：有原生 `platformEventId` 的消息/通知使用强键；没有原生 ID 的输入/群成员等入站事件在转回旧格式时必须提供原入站 `epoch`/`sequence`（否则抛错，禁止按正文去重），弱键沿用旧 `[..., "weak", epoch, sequence]` 规则。不同 `platformAccountId` 的原生路由键不同，原生账号域不会合并。
- 回复引用：`replyReferenceResolution` 返回 `none`/`same-conversation`/`verification-required`/`cross-conversation`；只有同会话引用可无需额外核验读取正文。

## 消息段

`SEGMENT_KINDS`：`text`、`mention`、`reply`、`image`、`audio`、`video`、`file`、`emoji`、`forward`、`unknown`。

- 规范化保留原始顺序并深冻结；文本 ≤8000 字符，单条消息 ≤40 段，转发 ≤20 条、嵌套 ≤2 层；未知种类降级为 `{kind:"unknown",label}`，`label` 仅接受安全短标识。
- 媒体段只保留受限 `reference` 与安全元数据（`name`/`mimeType`/`sizeBytes`/`durationMs`/`width`/`height`），丢弃 `url`/`file`/`raw` 等平台字段；`reference` 为 URL、`data:` 或 `name` 含路径时拒绝。
- `capabilityNamesForSegments` 将消息段映射为发送能力（`text`/`mention`/`emoji`→`message.send`，`reply`→`message.reply`，媒体段→`media.<kind>.send`）；`assertOutboundSegments` 拒绝空段、转发/未知段与外发媒体缺引用。
- 标准↔旧消息段转换（`standardSegmentsToLegacySegments`、`standardSegmentsToLegacyText`、`legacySegmentsToStandardSegments`）保持语义与顺序，旧段转回标准段时不产生 URL/原始字段；`audio` 对应旧 `record`，`emoji` 对应旧 `face`/`mface`。

## 能力声明

- 24 个标准能力名（`CAPABILITY_NAMES`）：20 个操作名 + `media.{image,audio,video,file}.receive` 与 `.send` 成对声明。
- 每项能力：`declared ∈ {supported, unsupported, unknown}`，`available ∈ {available, unavailable, unknown}`。`supported` 必须有实现标识（`implementation`），非 `supported` 不得声明实现；`unsupported` 只能 `unavailable`，`unknown` 只能 `unknown`；只有 `available` 不携带 `reason`，其他状态必须说明 `reason`。
- 缺失能力在 `createCapabilitySet` 中统一补为 `declared:"unknown"/available:"unknown"`（reason `<name>_not_declared`），不会默认支持。`capabilityNamesForSegments` 映射不到的能力必须显式声明后才能用于操作检查。
- `evaluateCapability` 按 `scope`（`private`/`group`/`space`）与 `accountIds` 过滤：作用域未声明返回 `unavailable`（`scope_<scope>_not_declared`），账号未授权返回 `unavailable`（`account_required`/`account_not_allowed`）。
- `combineCapabilities` 取所需能力的交集：全部 `available` 才 `ok:true`；否则按 `unsupported > unknown > unavailable` 选择失败状态，返回缺失能力列表与各项结果。
- `capabilitiesFromLegacyProfile` 把旧 `contract.js` profile（NapCat/OneBot 11 等）投影为标准能力：legacy `supported` 只视为声明支持，实例可用性必须由 `availability`（按标准能力名键控）给出，缺省保持 `unknown`（`instance_availability_not_reported`）；不支持/未知不会因 `extra` 被升级为 `supported`（抛 `BRIDGE_CAPABILITY_UPGRADE_FORBIDDEN`）；无实现标识的旧声明降级为 `unknown`。`applyCapabilityAvailability` 用新实例快照刷新可用性，未报告项回归 `unknown`，避免跨重启残留旧的 `available` 快照。

## 标准操作

- 20 个操作（`OPERATIONS`）：`message.send`、`message.reply`、`message.recall`、`message.history`、`typing.set`、`poke.send`、`reaction.send`、`friend.respond`、`profile.read`、`group.info`、`group.member.info`、`media.{image,audio,video,file}.send`、`space.feed`、`space.postLike`、`space.comment`、`space.publish`、`space.video.publish`。
- `createOperationRequest` 规范化并冻结请求：内部 ID/`accountId` 为字符串，`target` 按操作限定类型（`private`/`group`/`message`/`user`/`group`/`space`/`post`）；`message.send`/`message.reply`/`space.publish` 必须提供可外发消息段；`message.reply` 必须有 `replyTo` 且会话与目标一致；媒体发送/视频发布需带受限引用的 `media`；`friend.respond` 需 `decision` 与受限 `requestRef`；`reaction.send` 需 `emojiId`；查询类支持受限 `limit`（1–100）、`before`/`cursor`。不适用字段（如 `message.send` 的 `text`）会被拒绝。
- `requiredCapabilitiesForOperation` 汇总操作能力 + 段能力（+ 媒体发送的 `message.send`、回复的 `message.reply`）；`checkOperationCapabilities` 按目标会话作用域与请求账号执行组合校验。
- 回执 `createOperationResult`：
  - 查询类状态：`ok`/`failed`/`unsupported`/`unavailable`/`unknown`；写入类状态：`sent`/`failed`/`unsupported`/`unavailable`/`denied`/`unknown`。
  - `message.send`/`message.reply`/`media.*.send` 的 `sent` 必须带真实平台 `platformId`；其他写入操作需 `platformId` 或对象 `actual`。`unknown` 必须有 `reason`，且 `actual`/`platformId` 为空，不得当作成功。`actual` 仅允许受限 JSON（禁止平台原始负载、令牌、审批标记等键）。
  - `gatewayDispositionForResult`：只有 `sent` 才 `recordExecuted:true` 且对消息操作 `appendAssistantText:true`、对带平台 ID 的发送 `mergeSelfMessage:true`；`unknown` 时 `executed:null`、`terminal:false`、`resend:false`、`requiresTrustedReceipt:true`、`retryPolicy:"trusted_receipt_or_query_only"`，绝不自动重发；写入 `failed` 保留 `gateway_original_policy` 供原 gateway 重试策略处理；查询结果 `executed:false` 且 `terminal:true`。
- 回执幂等：`resultIdempotencyKey` 由 `requestId`/`attemptId` 组成；`mergeOperationResults(previous, next, {request})` 接受相同回执的重复提交（`duplicate:true, changed:false`），同一请求/尝试出现不一致回执抛 `BRIDGE_RESULT_CONFLICT`，保留原结果等待可信回执。

## 本地验证

已执行（T07 自有范围）：

- `node --check`：`contract-v1/{events,operations,capabilities,segments,index}.js`、`contract.js`、`standard-events.js`、`standard-operations.js`、`test/clotho-07-bridge-api.test.js` 全部通过（`SYNTAX_OK`）。
- `node --test test/clotho-07-bridge-api.test.js`：22 个测试全部通过（事件/段解析、admission、旧事件互转与去重、回复引用、组合能力交集与 legacy 投影、操作请求校验、发送/查询回执、gateway 处置、回执幂等与 unknown 不重发）。

## 真实能力与限制

- 本部分仅为契约层实现与定向单元测试；**真实 NapCat/OneBot 11 平台事件、真实发送回执、真实群/空间/好友接口均未验证**，未启动服务、未连接真实账号、未运行全量测试。
- 现有 adapter/gateway 尚未接入 `contract-v1` 的请求/回执路径；旧路由/幂等/发送边界继续由现有实现保持。后续接线需在各自范围内显式完成，不能把本契约测试当作上线或平台能力证明。
- `typing.set`、`message.recall` 等能力在不同后端上的支持与作用域以 legacy profile 声明为准；真实平台是否支持仍标为 `unknown`，除非实例可用性明确上报。
