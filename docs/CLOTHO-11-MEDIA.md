# CLOTHO 11-Media：媒体输入/生成/资源与投递分离

阶段目标：在现有 `input-media`、`resources`、`media-generation`、`extensions` 和 `gateway/edges` 之上补齐媒体能力的可注册、可降级与可审计边界；不替换既有实现，不改聊天凭据、真实账号、空间视频协议或生产配置。

## 能力注册（默认关闭）

`src/extensions/media-capabilities.js` 提供独立的媒体能力视图，避免把“能生成”“资源可用”“已投递”混为一谈：

- **输入解析 `inputCapability()`**
  - `typed` 文字始终可用（不付费）。
  - 现有 `vision`（图片）与 `asr`（≤60s 可信 PCM WAV）仍由 `inputMedia` 显式配置控制，默认关闭；付费前需显式 `baseUrl/model/apiKey/price/currency` 与宿主预算。
  - `ocr`、其他音频格式、`video_understanding` 等可选解析器默认不存在；只有通过 `MediaCapabilityRegistry.registerDecoder()` 显式注册、声明 `supports` MIME 列表并显式启用时才可用。
  - 解析器命中只按**可信检测 MIME**，发送者声明的扩展名不能单独让解析器生效（`declaredExtensionIgnored`）。
- **生成能力 `generationCapability()`**
  - `image`/`audio` 沿用现有 `mediaGeneration` 规则。
  - `video` 必须显式开启 `mediaGeneration.video.enabled`，并各自具备独立 `baseUrl/model/apiKey/price/currency`（不回退到聊天 `ai` key、不继承聊天凭据）；格式仅 `mp4`/`webm`，`maxDurationSec` 默认上限 600。`video` 默认不可用。
  - 现有 `MediaGenerationService.capabilities()` 增加 `video` 项；`available` 汇总三类生成能力。
- **投递能力 `deliveryCapability()`**
  - `chat`：仅 OneBot；图片/语音默认可用（宿主可显式关闭）；视频默认不可用，必须宿主声明 `chatCapabilities.video=true`。平台不支持时 `platform_unsupported`。
  - `space`：只有 Edge 明确声明 `imagePublish`/`video` 能力才可用。当前 `QzoneEdge` 的 `video` 明确为不可用（`no_verified_qzone_video_protocol`）；空间音频发布无协议，永远 `platform_unsupported`。
- **生成前预检 `generationForDelivery()`**：同时检查“生成开启且配置齐全 ∩ 目标平台可投递”。调用方必须在发起付费 provider 请求前检查；任一不满足都在生成前拒绝。

## 媒体产物与 TTL/来源

`src/media/artifacts.js` 的 `MediaArtifactStore`：

- `image`/`audio` 仍由 `ResourceRepository` 作为唯一权威（不复制二进制、不绕过原有 magic/MIME、路由可见性、来源版本与预算），只在其元数据中补充 `originType`/`origin` 和 TTL。
- `video` 目前没有可复用的资源 kind 或已验证平台协议：产物字节只写入状态根下受控目录 `data/media-artifacts/files/`（0600），数据库记录大小、sha256、来源与 TTL；`resourceId=null`，不是公开资源，不能直接用于聊天发送。
- `origin` 按白名单清洗（`type/jobId/taskId/derivationId/provider/model/providerJobId/providerRequestId/sourceKey/segmentId/purpose/providerRevision/audience`），不保存二进制、URL、凭据或任意嵌套对象。
- `verifyArtifact()` 检查 active/未过期/route 匹配（并复查资源）；`expireDue()` 标记过期并清理受控视频文件。过期产物不可用于投递。

## 派生记录账本（typed 修订 / 迟到 stale）

`src/media/derivations.js` 的 `MediaDerivationLedger`：

- 每条派生记录有独立 revision，绑定 `source_key + source_version + segment_id + purpose + derivative_kind + provider_revision`，不覆盖原记录。
- `observeSourceVersion()` 让同源更旧版本记录的活跃状态转 `stale`；版本不回退。
- 解析完成时若来源已有更新版本，记录直接以 `stale` + `late_after_source_change` 保存，只作证据，不能当作当前内容。
- `findReusable()` 只在来源版本、分段、用途、派生类型、provider revision 全部精确匹配且非 stale/invalidated/failed 时复用，confirmed 优先。
- `registerCorrection()` 为显式 typed 修订创建新的 `typed_correction` confirmed revision，把旧的活跃弱文本标为 `invalidated`（原始文本保留，不删除）；来源已前进时拒绝为 `late_correction`。
- `resolve()` 只有最新 confirmed revision 为强可用；unconfirmed 标记 `weak`；stale/invalidated/failed 明确拒绝。未关联 base 的记录不受影响。

## 生成任务（异步视频，默认关闭）

`src/media-generation/job-store.js` 与 `src/media-generation/jobs.js`：

- 现有 `media_generation_tasks` 迁移的 kind 与状态固定为 image/audio；新异步任务使用独立惰性表 `media_jobs`，不修改既有迁移、不破坏既有账本。
- 默认关闭；`start()` 先做重复请求检查，再检查生成+投递能力（平台不支持时在 provider 调用与预算预占前拒绝），再检查 provider 可用，最后创建任务。
- 预算流程：`reserve → markSubmitted` 后才接受任务；provider 明确未受理（`failed` + `definitelyNotAccepted`）才释放预算；网络/超时/未知一律 `unknown`，不自动重发，`poll()` 只用既有 provider job id；重启恢复把 `accepted` 转 `unknown`、`pending` 转 `cancelled` 并释放未提交预算。
- `poll()`：`pending` / `ready` / `failed` / `unknown`；`ready` 时校验并保存产物，按实际费用（整数）或配置单次结算一次预算；产物被资源/格式拒绝时任务 `failed` 但真实费用保留，不按 0 计。
- `cancel()`：`too_late` 保持受理状态；`cancelled` 是取消不是退款，费用按实际或配置价保留并单次结算；未知不重试。
- `expireIfDue()`：受理后超过 TTL 转 `expired`，费用按配置价单次保留结算，不调用 provider/publisher，也不产生可用产物。
- 成功只表示 `resourceReady`；任务结果和 usage 永远返回 `sent:false` 且 `published:false`。

## 聊天发送与空间发布分离

`src/media/delivery.js` 的 `MediaDeliveryService`：

- 独立回执表 `media_delivery_receipts`，按 `(request_id, target)` 唯一；`chat` 成功只写 `sent`，`space` 成功只写 `published`，互不推断。
- 只有 transport/publisher 返回明确成功状态且携带真实回执 id（`receiptId`/`messageId`/`tid`）才记录 sent/published；成功状态但缺 id、未知状态、异常一律未知。
- 重复请求、未知回执不重试（返回已存在回执、`platformCalls:0`）；能力不支持、产物过期/路由不匹配、transport/publisher 缺失均不发起外部调用。
- 空间投递可带 `jobId`：先检查 `jobs.expireIfDue()`，过期任务直接拒绝发布并返回结算信息（`platformCalls:0`）。
- 产物本身不记录 sent/published 状态，两类投递回执通过 `getReceipt({requestId,target})` 分开查询。

## 既有模块的改动

- `src/media-generation/service.js`（最小 diff）：
  - import 新能力模块；`capabilities()` 增加 `video` 项并纳入 `available` 汇总。
  - 现有 image/audio 资源登记 metadata 增加 `originType:"generation"` 与 `taskId`。
  - 新增 `generateVideo()` 生成前预检：默认关闭/配置不完整/通道不支持/平台不支持视频投递时直接拒绝（不调用 provider、不预占预算、不落任务）；通过预检也只返回 `async_job_required`，真实异步任务由 `MediaJobService` 受理。

## 测试（已执行）

`test/clotho-11-media.test.js` 仅使用临时 PNG/WAV/假 MP4 字节、假 provider、假 budget 与假 Edge，不访问网络。覆盖（7 个测试）：

1. 能力默认关闭、可信 MIME 才命中可选解析器、视频独立配置与平台投递预检；
2. 派生 revision、typed 修订 invalidated 原记录保留、迟到 stale、精确复用；
3. 产物 origin/TTL/过期清理与视频不进入公开资源；
4. 聊天 sent 与空间 published 独立回执、unknown 不重试、平台不支持零调用；
5. 视频任务默认关闭、平台不支持生成前拒绝；
6. 任务受理→轮询→成功只报 `resourceReady`、重复/未知/门控语义、单次预算结算；
7. 任务预算拒绝、未知受理、取消/过期费用保留、重启恢复。

**验证状态（本子代理）**：`node --check` 对 `src/extensions/media-capabilities.js`、`src/media/{artifacts,derivations,delivery,index}.js`、`src/media-generation/{job-store,jobs,service}.js`、`test/clotho-11-media.test.js` 全部通过（exit 0）；`node --test --test-reporter=spec test/clotho-11-media.test.js` 为 7 pass / 0 fail（exit 0）。未运行全量测试、未访问网络/真实账号/凭据。本次修复：`MediaJobStore.updateJob` 将布尔 `estimated` 归一化为 0/1（SQLite 绑定不接受 JS 布尔，曾导致成功状态未写入）；测试中 artifact 场景与资源仓储共用同一时钟；解码器 MIME 校验用例补齐 `mediaKind`。

## 集成与未验证项

- 新模块尚未接入 `src/index.js` / `src/gateway/` / `src/edges/qzone.js`（写权限外）；需要主流程或后续任务按显式配置接入 `MediaArtifactStore`、`MediaJobService`、`MediaDeliveryService` 并注册真实 transport/publisher 适配器。
- `config.js` 的严格校验目前没有 `mediaGeneration.video` 字段（写权限外）；在加入正式配置 schema/校验前，生产配置启用视频会被现有校验拒绝（保持默认关闭的安全结果）。
- 真实 provider、NapCat 媒体发送、空间视频发布协议、真实账单均未验证；按约定标注为 unknown。
- `MediaJobService` 的 `start` 假定宿主 `budget` 提供 `reserve/markSubmitted/settle`；若主流程未注入预算，能力检查会以 `no_budget` 拒绝，符合“预算不足诚实降级”。
