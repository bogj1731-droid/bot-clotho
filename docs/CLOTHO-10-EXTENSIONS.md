# Clotho v2 · 10-Extensions（可选扩展统一能力、门与降级）

状态：**partial（可运行接线 + 能力门已落盘；部分子路线仅到“显式构造/能力声明”，未接入 HTTP/控制台、定时调度或真实外部端）**。
本文件是本阶段当前实现说明；上游 07–09 的契约为准，不修改 `docs/CLOTHO-09-VECTOR.md`、`docs/CLOTHO-10-QZONE.md`、`docs/CLOTHO-11-MEDIA.md` 等既有文档。

## 1. 已落地内容

- **统一能力视图/门**：`src/extensions/capabilities.js` 新增只读能力注册表与 `preflight()`；能力只由显式配置、Edge 声明和当前装配推导，模块存在不等于可用。
- **默认关闭**：默认配置下不构造向量运行时、不打开派生向量 SQLite、不启动索引/重建、不创建空间服务或第二个 60s 定时器、不发起任何付费/平台调用。`src/index.js` 只有在配置显式启用时构造对应服务。
- **向量**：`src/config.js` 归一 `vector`；`src/index.js` 在显式 ready 时装配 `VectorRuntime` 并把 `vectorService`/只读 Memory facts 适配器注入 `RecallService`；`src/recall/service.js` 增加可选向量检索与失败降级。默认 off 时 Recall 行为不变。
- **空间**：`src/index.js` 仅在 `config.qzoneSpace.enabled === true` 时以既有 `qzoneEdge` 构造 `QzoneSpaceService` 并 `init()`；协议仍只有 `QzoneEdge`，`feed`/`postLike`/`video` 固定不可用，`unknown` 不重放；未新增协议/发送路径/定时器。
- **媒体**：能力视图消费现有 `inputMedia`/`mediaGeneration` 配置与 `media-capabilities` 注册表；typed 输入免费，vision/asr 与生成媒体须显式配置价格/密钥/预算；视频生成明确 `video_generation_unimplemented`；不新增第二 transport/publisher/计费。
- **配置**：`vector`、`qzoneSpace` 默认值、校验、字段白名单与密钥继承（空值不覆盖旧 key）；现有 `inputMedia`/`mediaGeneration` 兼容键与默认关闭保留。
- **测试**：新增 `test/extensions-contract.test.js`（8 项）。

## 2. 配置键与默认值

### 2.1 vector
默认值来自 `normalizeVectorConfig({})`：

```js
{
  status: "off",
  reason: "disabled",
  enabled: false,
  backend: "off",
  provider: null,
  model: null,
  revision: null,
  dimension: null,
  normalization: null,
  modelKey: null,
  minSimilarity: 0.72,
  currency: "CNY",
  timeoutMs: 15000,
  limits: { maxBatchTexts: 16, maxBatchChars: 24000, maxQueryChars: 4000, maxAllowedEntries: 1000, maxQueryCandidates: 200, maxBatchesPerRun: 4 },
  remote: null
}
```

显式就绪规则（`src/vector/config.js` 的 `normalizeVectorConfig`）：

- `vector.enabled: true` 且 `vector.backend: "local" | "remote"`；否则保持 `off`/`unavailable`，不打开派生库、不构造 provider。
- 模型：`provider`/`model`/`revision`/`dimension`（1..MAX_DIMENSION）/`normalization`（默认 `l2`），或完整 `modelKey`；不一致/缺失返回 `incomplete_model_config`、`invalid_model_key`、`model_key_mismatch` 等。
- 可选：`minSimilarity`（0..1）、`currency`、`timeoutMs`（10..120000）、`limits.*`（各自范围见 `src/vector/config.js`）。
- `backend === "remote"` 必须提供 `vector.remote.endpoint`（http/https，无长度/协议异常）、`vector.remote.allowedPurposes`（`index`/`query` 子集，缺省为空数组）、`vector.remote.priceMicrosPerMillionTokens`（非负安全整数，缺失为 `remote_price_missing`）、`vector.remote.apiKey`（启用时必须非空，缺失/非法为 `remote_api_key_invalid`）。`vector.remote.timeoutMs` 优先于顶层。
- 密钥只保存在 `config.vector.remote.apiKey`，与聊天/媒体密钥隔离；能力描述、日志与错误不输出密钥。配置更新时提交空 `apiKey` 会沿用 `previous.vector.remote.apiKey`（与现有媒体密钥继承一致）；沿用现有配置 JSON 存储方式，不新增单独 Secret 存储。
- 本地模型默认 `paid:false, micros:0`；远程按每百万 token 计费，未知价保持 `known:false, micros:null`，不记 0。

### 2.2 qzoneSpace
```js
qzoneSpace: { enabled: false }
```
只接受 `enabled` 布尔字段，未知字段/非布尔值在配置校验时拒绝（`qzoneSpace 不支持字段 …` / `qzoneSpace.enabled 必须是布尔值`）。

### 2.3 inputMedia / mediaGeneration（继承既有键，默认关闭）
- `inputMedia.enabled: false`；`inputMedia.asr.enabled: false`、`inputMedia.vision.enabled: false`；启用 provider 时必须显式 `apiKey`、`priceMicrosPerRequest` 且配置 `budget.currency`。
- `mediaGeneration.enabled: false`；`image.enabled: false`、`audio.enabled: false`；同样要求显式 key/price/预算币种。`mediaGeneration` 只允许 `enabled/resourceTtlMs/image/audio`，**不支持 `mediaGeneration.video` 字段**（配置校验拒绝，不伪造成功）。

## 3. 统一能力视图与预检 API

`src/extensions/capabilities.js` 导出：

```js
EXTENSION_IDS // ["vector","qzone-space","media-input","media-generation"]

createExtensionCapabilities({
  getConfig, config,          // 函数或对象；每次调用读取最新配置
  edge,                        // QzoneEdge 或假 Edge
  vectorRuntime,               // 运行时对象或返回运行时的函数
  qzoneRuntime,                // 运行时对象或返回运行时的函数
  budget, budgetAvailable,    // BudgetService / 可用性可选覆盖
  channel,                     // 默认 "onebot"；媒体投递通道
  mime, decoders, chatCapabilities
}) -> { list(), describe(id), get(id), preflight(id, operation) }
```

每个 descriptor 至少包含：

`id`, `kind`, `enabled`, `available`, `status`（`off` / `unavailable` / `ready`）, `reason`, `transport`, `source`, `configuredBy`, `permissions`, `cost`, `degrade`, `details`。

`preflight(id, operation)` 为只读预检，不调用平台、provider 或预算，返回：

```js
{ ok, id, operation, reason, platformCalls: 0, providerCalls: 0, budgetCalls: 0 }
```

- 未传 `operation` 时只检查能力级 `enabled + available`。
- 任一条件不满足在外部调用前结构化拒绝（`platformCalls/providerCalls/budgetCalls` 均为 0）。
- `media-input` 的 `typed` 免费能力在显式预检时可绕过总开关（不触发付费 provider/预算）；付费能力仍需启用、配置与预算条件。现有 `input-media` 的 typed/weak/unknown 语义未改动。
- 预检本身不执行真实调用；真正调用仍必须经过各服务自己的权限/幂等/预算权威。

### 能力矩阵（默认配置）

| id | kind | enabled | available | status | 主要 reason | transport | 计费 |
|---|---|---|---|---|---|---|---|
| vector | vector | false | false | off | disabled | null | 本地 0 / 远程按 token，未知价 null |
| qzone-space | qzone-space | false | false | off | disabled；启用后若缺 edge/能力则 edge_missing、edge_capabilities_unavailable、… | qzone-edge（仅 ready） | 0（QQ 空间 API） |
| media-input | media-input | false | false | off；typed 子能力 detail 可 free | disabled（付费未启时） | input-media-service（仅 ready） | typed 0；vision/asr 显式价，未知 null |
| media-generation | media-generation | false | false | off | disabled；启用但缺价/缺预算/… | existing-gateway（仅 ready） | image/audio 显式价；video 不可用 |

显式启用后的部分固定/降级 reason：

- 空间：`feed: "no_verified_feed_protocol"`、`postLike: "send_like_is_account_like_not_post_like"`、`video: "no_verified_qzone_video_protocol"`；`reply` 仅当底层 Edge 明确声明 `strictReply` 才可用（既有 `QzoneSpaceEdge` 已按此归一）。`publish` 仅按 Edge 的 `textPublish/imagePublish` 声明可用，`videoAvailable:false`。
- 媒体生成：`video` 无条件 `available:false, reason:"video_generation_unimplemented"`；chat/space 两路都保持不可用，不因配置存在而伪造 ready。
- 向量：`vector_runtime_unavailable`、`invalid_config`、`remote_price_missing`、`remote_endpoint_missing`、`purpose_not_allowed` 等由配置/运行时返回。

能力视图里的费用只作展示/门控摘要，**不是第二计费权威**：真正扣费只走既有 `BudgetService`。仅当没有启用任何付费 provider 时才把费用说明为 `known:true, micros:0`；启用 provider 而价格未知时为 `known:false, micros:null`，不把未知价写成 0。

## 4. 装配接线（`src/index.js`）

1. **向量运行时**（在 `memoryService`/`conversationState` 初始化之后）：
   `createRecallVectorRuntime({ config: getConfig(), memory: memoryService, stateRoot, budget, logger })`。
   仅在 `vector` 归一为 `status === "ready"` 时打开派生库 `stateRoot/vectors.sqlite` 并构造 provider/source/service；否则返回 `available:false` 及原因，不产生文件/网络调用。
2. **Recall 注入**：仅当 `vectorRuntime.available === true` 时，向 `RecallService` 注入 `vectorService` 和 `factsProvider: createMemoryRecallFacts({ memory: memoryService })`。默认/不可用时不注入，保持原有回忆行为。
3. **空间服务**：在既有 `qzoneEdge = createQzoneEdge(...)` 之后，仅当 `config.qzoneSpace.enabled === true` 时构造 `QzoneSpaceService({ storage, edge: qzoneEdge, now, isAwake })` 并 `init()`；初始化异常被捕获，记录 warn 并标记运行时 `{available:false,reason:"qzone_space_init_failed"}`，能力视图保持不可用。
4. **能力视图**：构造 `createExtensionCapabilities({ getConfig, edge: qzoneEdge, vectorRuntime, qzoneRuntime: () => extensionRuntime.qzoneSpace, budget })`，当前只在 `src/index.js` 内部持有，**未挂到 HTTP/server/控制台**（按任务约定留给后续阶段）。
5. **关闭**：`shutdown` 把 `vectorRuntime.close()` 与 `store.close()` 一起 `Promise.allSettled`，避免派生库句柄泄漏；不自动删除/重建数据。

向量检索只作为 Recall 的附加命中：在既有 ReadGate/allowedIdsAndRevs 之后调用，返回 `{id,rev,similarity}` 命中；返回前复查 stale/授权；任何非 `ok`（失败/超时/部分/不可用）直接回落原词法/关系结果，不改变回忆权威或排序权，不把派生索引当事实来源。向量索引不自动启动/重建。

## 5. 空间与媒体边界

### 5.1 空间
- 唯一协议边界仍是 `src/edges/qzone.js`（`QzoneEdge`）；`src/qzone/space-service.js` 只调用其声明能力（`publish/comment/reply/likePost/detail/comments/...`），不直接发 HTTP、不读 Cookie/凭据。
- `QzoneSpaceService` 自身负责稳定 `requestId` 意图、`pending → sending → sent/failed/unknown` 持久化、重启 `sending → unknown`、未调用取消、unknown 不重放、游标仅成功后前进；与 09 的 `qzone_intents/qzone_attempts` 共用权威，本阶段不新增第二个 60s owner/timer。
- 真实 `QzoneEdge` 未声明的能力保持 unavailable；`send_like` 仅作为账号赞，不作为帖子 `postLike`。

### 5.2 媒体
- 输入：typed 永远免费；vision/asr 仍需 `inputMedia.enabled` + 对应 provider 显式配置（API key/baseUrl/model/价格）+ 币种/预算；未知 MIME 不触发 decoder。原有 `input-media` 服务/语义未修改。
- 生成：图片/音频沿用既有 `media-generation` 服务（显式启用、价格、预算、job/产物/收据），能力视图只读取配置与 Edge/通道声明，不创建第二 transport/publisher；聊天仍经 Gateway、空间仍经 Edge。生成成功不等于已发送。
- 视频生成未实现：配置不接受 `mediaGeneration.video`，能力视图固定 `video_generation_unimplemented`；没有假的 provider/Job/投递路径。

## 6. 降级与回滚

- 配置关闭即可停止新调用：`vector.enabled=false` / `qzoneSpace.enabled=false` / `inputMedia.enabled=false` / `mediaGeneration.enabled=false`。
- 运行时失败不伪造 ready：向量 runtime 失败时 Recall 回落原结果；空间初始化失败保留 `unavailable`；生成能力缺失在 provider/预算前拒绝（`platformCalls:0`）。
- 已受理/未知结果保持原状，不盲删任务、费用或产物；派生向量库可重建，但不自动删除。
- 能力/降级日志不输出密钥、Cookie、正文或主机绝对路径。

## 7. partial 与未验证项

- **QzoneSpaceService 未接入 09 调度/任务生成链**：当前仅在显式启用时构造、初始化并出现在能力视图中；未把它挂到 ScenarioScheduler/QzoneScenarioCoordinator 的 tick 生产消费链，也未把账号/作者/受众门回调接入 `QzoneSpaceService` 的默认放行参数。空间服务能力可用性只表示模块/Edge 能力声明就绪，不表示已有自动巡检/互动任务在跑。仍保持单一 owner、无新定时器。
- **qzone 状态表**：显式启用后 `QzoneSpaceStore.ensureSchema()` 会在既有主库惰性创建 `qzone_feed_cursor` / `qzone_post_state` / `qzone_comment_state`（不新增迁移编号/schema 版本，复用 013 的 `qzone_intents/qzone_attempts`）。这属于本阶段既有 `space-store` 行为；若按任务“不能写入主库新表结构”的最严格解释，需要主代理确认/调整。默认关闭不会触达。
- **无 HTTP/控制台能力入口**：仅模块 API；server/console 未改。
- **无自动向量索引/重建**：只装配检索运行时，不启动后台索引任务（符合任务约束）。
- **真实外部端未验证**：远程 embedding、真实 Qzone/NapCat/cookie、图片/音频 provider、预算实扣与真实配置 CAS 均未联调；仅使用本地/假实现与合约测试。
- **测试子集**：规定定向集合 7 文件共 68 项，66 通过、2 失败；2 失败均在 `test/input-media.test.js`（既有 Engine/AccessContext 夹具缺字段导致 `suppressed:"context_invalid"`），本阶段未修改旧测试断言，未在干净基线重跑确认；完整记录见 `T10/self-test.md`。未跑全量 `npm test`/`npm run check`。
- **video 生成**：未实现，配置键不接受，能力视图明确 unavailable（不伪造 partial 为 ready）。

## 8. 定向验证记录

详细命令、退出码与日志路径见 `.harness/runs/20261215-clotho-v2-impl/T10/self-test.md`。新增 `test/extensions-contract.test.js` 覆盖：默认关闭与零调用预检、向量用途/运行时/密钥隔离、空间能力矩阵、typed 免费与付费门、未知价格/video 不可用、默认不打开向量派生库与 Memory facts 只读适配、Recall 向量失败降级与授权复查、无密钥泄露/无第二发送或计费权威。
