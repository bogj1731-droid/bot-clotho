# 阶段 7：空间、授权资源、输入媒体与生成媒体

> 本文是阶段7当批记录，保留当时的实现、验证与限制；后续阶段已改变部分边界。当前框架名为 bot-clotho（内部默认人格仍为 Alice），现行使用与维护见 [README](../README.md) 与 [维护指南](MAINTENANCE.md)。文中提到的开发时内部日志/自测记录未随仓库提供；涉及许可与 push 的表述均为当时状态。

**阶段7已完成约定实现与分批合成验收。** 原一次全量为777项/755通过/6失败/16跳过，check退出0；唯一新增核对确认F1–F7后，用户先追加预算6→7，FINAL-FIXES相关子集100/100通过；父抽验发现F7服务样本未覆盖真实入口，用户再批准7→8。FINAL-F7-INGRESS已补生产接收hook，以1个新增样本验证旧provider返回前保存typed修订、晚结果不覆盖、同事件服务命令消费幂等。100与1分别记录，不宣称修后全量通过或完整进程/路由槽争用演练；真实provider、计费、QQ/NapCat/空间仍未验证。不重跑全量/check或第二review；以下旧批次是历史，不代表已修缺口仍存在。许可调整当时继续暂停，未推送。

本文件记录阶段7的Edge、场景、恢复原PRD的资源只读桥、INPUT与GENERATION五个检查点；原错误旧库迁移没有提交，过程历史保留。A1已交付；A2的协调器/SQL轮询交接已接线，S7C 已把显式@去重从旧JSON收敛为 `qzone_intents` 单权威并保留旧状态导入，A2 代码与合成验证通过，但真实空间回执仍未验证。S7B 原实现按父任务要求把旧表情一次性迁入新资源库并改为新库唯一新写，与 PRD A3“保留旧 StickerLibrary 独立权威、只读桥接、不批量迁移”冲突；用户已选择恢复原 PRD，RESTORE 批已回退该迁移并接线只读桥。S7B-INPUT 已实现 A3 的入站媒体事实、按需 ASR/视觉提取、typed 确认/纠正与弱输入门；S7C-GENERATION 已实现默认关闭、显式配置的 OpenAI 兼容图像/TTS 生成任务、受控资源与聊天语音单元。RESTORE 只运行恢复后的资源4、旧表情23、表达11合计38项相关样本及7文件语法检查；INPUT 只运行本批 input-media 9项与语法检查；GENERATION 运行本批10项与受影响子集，不与前批重叠结果相加。过程偏差有一次只打印固定字符串的node-e、一次tail读取自有语法日志和ls/wc元数据盘点；无命令源码写入、访问拒绝或真实数据操作，不作为后续例外。

A2相关子集105/105（17新增+88既有），8源文件语法通过；无阶段末全量/真实账号或provider调用。过程偏差为只读shell tail/grep与一次node-e方法名诊断，违反工具读取约束但无项目命令写入、权限拒绝或绕权；不把它作为后续例外。状态分三层：

- **代码就绪（code-ready）**：`src/edges/qzone.js` 是现有发布与网页读评的唯一平台 Edge；Publisher、Comments、index 已实际消费它。
- **合成验证（synthetic）**：仅用假 OneBot / 假 fetch 的 `node:test` 样本验证，未连接 QQ、NapCat、空间或任何 provider。
- **真实未验证（real-unverified）**：没有在安装版 NapCat 或真实 QQ 空间上发过帖子、评论，也没有验证真实 `get_cookies`、网络回执或账号可见范围。能力矩阵中的 `installedVerified` 固定为 `false`。

INPUT检查点证据：仅本批9项合成测试/9通过、15个文件语法退出0，没有额外既有子集或全量，不与RESTORE的38项叠加。读取工具偏差为只读shell grep/sed/tail；未命令写源码、未遇宿主权限拒绝。首轮夹具未注入DNS lookup，example.com被应用SSRF私网检查拒绝，后改为注入公共地址+假fetch，未放松生产门；因此“未联网”不应解读为完全没有触发过系统DNS查找，未连接真实provider/QQ平台HTTP。S7C 已补齐 A4 生成与 A2 显式@SQL权威，代码与合成测试通过；真实 provider、真实费用、真实 QQ/NapCat/空间回执仍未验证。

## 能力矩阵

| 操作 | 可用 | transport | 依据与限制 |
| --- | --- | --- | --- |
| feed（好友动态流） | 否 | null | `no_verified_feed_protocol`；不猜接口。 |
| userPosts（指定用户帖子） | 是 | web | 既有 `fetchMoods`/`fetchPost` 兼容实现；只按显式目标读取，不做全好友扫描。 |
| commentTree | 是 | web | 复用 `fetchPost` 的评论列表。 |
| postLike（帖子点赞） | 否 | null | `send_like_is_account_like_not_post_like`；QQ 账号名片点赞不能冒充帖子点赞。 |
| comment（顶层评论） | 是 | web | 既有 `addComment`，`topicId = owner_tid`。 |
| publish（文本） | 是 | native-onebot | 唯一 `send_qzone_msg`；必须有非空 `tid` 才算 sent。 |
| publish（HTTPS 图片 URL） | 是 | native-onebot | 只接受 HTTPS URL；不上传本地文件、不读取本地路径。 |
| visibility | 是 | native-onebot | `ugc_right ∈ {1,4,16,64,128}`；16/128 必须提供非空 `target_uins`。 |
| video | 否 | null | `no_verified_qzone_video_protocol`；聊天视频不等同空间视频。 |

能力对象由 `src/edges/qzone.js` 的 `CAPABILITIES` 固定导出；`Publisher.status().capabilities.operations` 复用同一矩阵，不维护第二份声明。

## Edge 接口

入口：

```js
createQzoneEdge({ onebot, fetchImpl, logger, timeoutMs, now, webClient })
```

- `capabilities()` / `resolveTransport(operation)`：逐操作能力与唯一 transport。
- `publish({ content, images, ugc_right, target_uins })`：只调用 `onebot.call('send_qzone_msg', ...)`。返回 `{ ok, transport, action, providerId, evidence }`；`providerId` 来自非空 `tid`。
- `ensureSession()`：内部取 `get_cookies(user.qzone.qq.com)`，对外只返回 `{ uin, gtk, fetchedAt }`，不返回 cookie/skey/pSkey。
- `hasSession()` / `invalidateSession()` / `getFriendIds()`：内存会话状态与鉴权失效；Cookie 不落状态文件、日志、资源或导出。
- `fetchMoods` / `fetchPost` / `fetchCommentTree` / `addComment` / `replyComment`：只经既有 `QzoneWebClient` 网页兼容实现。
- `fetchFeed` / `likePost` / `publishVideo`：直接抛 `QZONE_<OP>_UNAVAILABLE`，不调用任何 transport。

发布校验顺序：正文 → 图片数组/HTTPS → `ugc_right` → `target_uins` 格式 → 16/128 非空 → native transport 存在 → 调用。参数/可见范围不合法时 `dispatched=false`；请求已发出但没有 `tid` 时抛 `missing_tid` 且 `dispatched=true`，由上层记 `unknown`。

## 真实接线

- `src/index.js`:51 引入 `createQzoneEdge`；`:1572` 创建一个 `qzoneEdge`；`:1577` 传给 `QzoneCommentsManager`，`:1599` 传给 `QzonePublisher`。两者消费同一实例，不是空接口或第二份实现。
- `src/qzone.js`:5 引入 Edge；`:170`/`:207` 构造函数接受并创建 Edge；`:327` 状态中新增 `operations` 能力矩阵；`:551–564` 发布改走 `edge.publish`，`unknown` 仍由 `edge.isAmbiguousFailure` 分类。outbox、门禁、来源复查、去重和小时限仍留在 Publisher。
- `src/qzone-comments.js`:7 引入 Edge；`:327–334` 构造函数接受并创建 Edge；`:352–358` 保留 `manager.web` 兼容接缝，实际仍转发到 Edge 内部的网页兼容实现；`:488`/`:543`/`:619`/`:674–680`/`:866`/`:900`/`:1129`/`:1264` 分别使用 `fetchPost`/`addComment`/`hasSession`/`ensureSession`/`getFriendIds`/`fetchMoods`/`invalidateSession`/`replyComment`。Hub 选人、`seenComments`、父节点、`nestedReplyFallback` 和 unknown 语义未改。
- `src/qzone-web.js` 本批未改；仍是网页读评的唯一兼容实现，Cookie 只存在于其内存 `session`。

## 不变量与边界

- **单一 transport**：发布只有 native `send_qzone_msg`；写请求已开始或结果 ambiguous/unknown 后不切换网页 transport 重发。网页侧只承担既有读帖/评论。
- **unknown 不重放**：非空 `tid` 才 sent；缺 `tid` 或超时等归为 ambiguous，Publisher 记 `unknown`，`findIdempotencyBlocker` 阻止同文再次自动发布。
- **受众不扩大**：`ugc_right` 与 `target_uins` 显式校验；16/128 缺名单直接拒绝；不把不支持的可见范围降级为好友/公开。图片只 HTTPS。
- **Cookie 边界**：`get_cookies(user.qzone.qq.com)` 只在网页兼容实现的内存会话中；Edge 的 `ensureSession` 已脱敏；`qzone-comments.json` 不写 Cookie；无新消费者或跨域读取。
- **父子节点**：顶层评论 `topicId = owner_tid`；楼中楼 direct 回复保留 `topicId = owner_tid__1` 与父评论 `commentId`；`nestedReplyFallback` 默认仍为 false。
- **能力诚实**：feed/帖子 like/video 没有已核实协议，保持 unavailable；QQ 账号 `send_like` 未被使用。

## 测试与证据

- `test/qzone-edge.test.js`（新增，6 个样本）：能力矩阵与 unavailable、发布 payload/`tid`、受众与图片拒绝、网页父节点与 Cookie 脱敏、Publisher 共享 Edge 且 unknown 不重发、Comments 共享 Edge 且状态文件无 Cookie。
- `test/qzone.test.js` + `test/qzone-comments.test.js`（既有，52 个样本）通过。
- `test/stage3-proactive.test.js`、`test/resource-closure.test.js`、`test/stage3-resource-producers.test.js`（直接受影响子集，29 个样本）通过。

本批最终相关子集合计87/87（6新增+81既有，0失败/0跳过，早期重跑不叠加），5个JS语法检查退出0；未跑阶段末全量/check或真实平台。命令、临时目录、日志与失败修正见同批 `self-test.md`。测试均为合成环境，不代表真实安装版 NapCat/QQ 空间已验证。

过程偏差保留：只读盘点实例曾用ls/wc，EDGE实现实例曾用一次tail读取自有测试日志，均违反工具读取纪律；无命令写项目/权限拒绝，不是后续可沿用的例外。代码写范围符合声明不等于过程完全合规。

## S7A-SCENARIO：有限窗口、持久 once 与旧生产器交接（A2/A5）

- **代码就绪**：`src/hub/scenarios/qzone.js` 新增 `QzoneIntentStore` / `QzoneScenarioCoordinator`；迁移 `src/storage/migrations/013-qzone-scenario.js`（`src/storage/sqlite.js`:56/:120 注册 version 13）把空间意图、尝试、旧状态交接和轮询计划落到 SQLite（`qzone_intents` / `qzone_attempts` / `qzone_handoffs` / `qzone_schedule`）。`src/index.js`:1608 构造协调器，`:1634` 让 `qzoneComments.pollNow` 转发，`:1938` 由 `ScenarioScheduler` 注册 `qzone-scenario`；生产启动不再调用 `qzoneComments.start()` 或 `autonomy.start()`。
- **单一 owner 与窗口**：协调器是空间发布、自帖评论轮询、动态流浏览/点赞的唯一 60s 生产入口；先过 `qzone.enabled`、`policy.paused`、`policy.autoActions`、demo、恢复就绪、作息（`stage3.rhythm` 与 `autonomy.quietHours`）门，失败直接返回 0 Edge / 0 模型调用。发布额外要求 `qzone.autoPublish`，评论要求 `qzoneComments.enabled`，浏览/点赞要求 `qzone.scenario.browse`。
- **持久 once**：发布以 `qzone_publish:<account>:<slot>` + 材料 hash 认领；评论以 `qzone_comment:<account>:<owner>:<tid>:<node>:<material>` 认领；点赞以 `qzone_like:...` 认领。`claim` 对同节点 legacy / 同材料 / `generating|sending|accepted|unknown` 返回 duplicate；`recover` 把过期 pending 作废、把 `generating/sending/accepted` 改为 `unknown`（`restart_interrupted`），不重放或重新计费。`qzone_attempts` 记录 transport、dispatched、providerId 与错误码。
- **旧状态交接**：只读导入 `data/autonomy.json` 与 `data/qzone-comments.json`，不改旧文件。Autonomy 过期 `nextAt` 直接作废并写 `missed_no_catchup`，未来计划保留；Comments 的 `ownPosts` / `externalPosts` + `seenComments` 映射为 legacy intent（baseline/sent/unknown/dry_run/filtered/skipped），保留真实 post/node 键。Autonomy 的 init/reconcile 也改为过期不补发（`src/autonomy.js`:182/:251），生产不再启动它。
- **来源与受众**：评论从平台真实 `tid`、评论 id、父节点构造 source（`source_post`，`postKey=<self>_<tid>`），经 `SourceService.observe` + `ReadGate.captureSnapshot`；发送前重查材料版本、来源快照、作息、暂停、授权/好友关系。父楼中楼仅在顶层已回复时 direct，保留 `replyToId ?? id` / `threadId` / `nestedReplyFallback`，不降顶层。
- **手动检查**：`qzoneComments.pollNow` 在 `owner` 存在时转发 `manualPoll()`，仍过平台/暂停/恢复/作息门，避免 Web 手动轮询与 SQL owner 双写。
- **显式 @**：Comments 的 `handleMention` 保留；当它运行在已有同 route 父工作时，`#runCommentWork` 用父 origin + `joinExisting:true`（`src/qzone-comments.js`:1073-1076），不再父等子/子等父。自帖轮询路径已由协调器接管，Comments 自身 timer 不启动。
- **能力边界**：动态流与帖子点赞按 `capabilities()` 判断；真实 `feed.available` 与 `postLike.available` 仍为 false，所以真实配置下 0 调用。文本发布仍只走 native `send_qzone_msg`，回执 `tid` 才 sent；手动轮询、评论/发布 attempt 与旧 JSON 不存 Cookie。

### 测试与证据

- `test/qzone-scenario.test.js`（新增，17 样本）：旧 Autonomy 过期不补发、旧 `seenComments` 幂等导入、同帖浏览/点赞至多一次且 0 模型、feed/postLike 缺能力 0 调用、评论 baseline 与新顶层/楼中楼父子、材料修订新候选、显式 @ 父工作内 join 同 route、重启 unknown 不重放、sleep/disabled/paused/restore 各 0、发布 slot 一次与回执、发送前暂停、迁移四表。
- 直接受影响子集 105/105：qzone-scenario 17、autonomy 8、stage3-proactive 13、qzone-comments 29、stage3-runtime-migrations 2、sqlite-storage 8、integration-wiring 9、server 19；全部 exit 0、0 fail、0 skip。`node --check` 8 个改动源码文件 exit 0。
- 本批未跑阶段末全量 `npm test` / `npm run check`，未连真实 QQ、NapCat、空间或 provider；真实窗口、Cookie、安装版回执、受众可见性仍未验证。命令、cwd、tmp、日志、失败修正见同批 `self-test.md`；接口、表、旧 owner、行号见 `handoff.md`。

## S7B-RESOURCES-RESTORE：新资源独立治理 + 旧表情库只读桥接（A3/A5）

- **权威恢复（用户决定）**：本批不是新功能批，而是纠正父任务定义偏差。PRD A3 第 55 行要求“保留旧StickerLibrary独立权威，通过统一只读验证桥接，不把全部旧表情批量迁移”。父上批 Task 误把交付定义为“旧库一次性迁入新库 + 迁移后新库唯一新写”，其未提交代码因此与已确认 PRD 冲突；用户选择“恢复原 PRD（推荐）”。本任务只改代码与文档，不改 PRD 字句、不追责子代理、不推翻新资源库中足够的能力。
- **旧库仍是原 owner**：`src/stickers.js` 恢复旧 `index.json`/旧文件写路径与 claim/list/verify/admin API；构造不再接收 `resources`，`init()` 不再 `importLegacySticker`，不再有 `resourceMode`/`#saveIndex` 提前返回；新增只读 `hydrateResource({id,access})`（先 verifyResource，再 fileFor+readFile，返回短期 dataUrl，不写 index/usage）。旧文件 `data/stickers/files` 不复制、不删除、不由新库清理。
- **新库只治理新媒体**：`src/storage/migrations/014-resources.js`（`src/storage/sqlite.js`:60/:129 注册 version 14）只保留 `resources` 新表（`id/kind/owner/visibility/route_id/mime/size/sha256/file_rel/status/created_at/expires_at/updated_at/metadata_json`）与 `resource_sources`；已移除 `file_authority/legacy` 列与 `importLegacySticker`/旧目录引用。`ResourceRepository`（`src/resources/repository.js`）的 register/registerDownload/verifyResource/readBytes/hydrate/getMetadata/listInternal/findBy*/deleteBySourceKeys/cleanup* 保持 source+精确 version+route/TTL/撤源门；正文只在 `data/resources/files`（0600、临时名 rename、拒绝 symlink），`cleanupTemporaryFiles` 只扫本目录。
- **统一只读桥**：新增 `src/resources/authority.js` 的 `createResourceAuthority({stickers,resources})`，按单元 `resource.kind` 的受信枚举（sticker|image）分派：sticker 走 `StickerLibrary.verifyResource/hydrateResource`，image 走 `ResourceRepository.verifyResource/hydrate`；未知 kind、缺 id 或 hydrate 结果非 `data:image` 一律拒绝。`src/gateway/expression-plan.js` 的 `normalizeMediaResource` 保留 host kind 并只接受该白名单；模型不能自选类型升级。
- **Gateway 只存引用**：`deliverExpressionPlan` 在注入 hydrateResource 时把 image 单元描述符收窄为 `{kind:"image",payload:{resourceId}}`；`deliverUnitPlan` 每单元先 verifyResource、再对 image hydrate，失败即 `untrusted_media` 并取消剩余单元；`replyForUnit` 只用本次 hydrated，永不写回计划/账本/历史。旧 inline `data:image` 与旧合法 public/route 表情仍可走兼容路径；无 id 的 `inline_compat` 仍拒绝。
- **真实接线**：`src/index.js` 构造 `ResourceRepository` 后单独构造 `StickerLibrary`（不再注入 resources）；在 `createReplyFlow` 前构造 `resourceAuthority` 并注入 verifyResource/hydrateResource；删除投影两类对象各自清理（`resources.deleteBySourceKeys` 与 `stickerLibrary.removeBySourceKeys`），新库清理只扫 `data/resources/files`。
- **兼容/限制**：旧管理/展示列表 `listPublic()` 仍含 route/unknown，这只是管理视图，不是发送授权；发送仍由 claim/verifyResource 的当前 access 与来源决定。RESTORE 当时未实现 ASR/OCR/视觉纠正/图像/TTS provider/生成任务，也未接真实 QQ/NapCat/空间/网络；这些后续由 INPUT（ASR/视觉）与 GENERATION（图像/TTS/生成任务）补齐，见后两节。`data/resources` 只是运行期状态根，本批未触碰真实 `data`。

### 测试与证据

- `test/resources.test.js`（4 个样本，已按恢复后边界改写）：① 旧 StickerLibrary 独立：不注入新库、初始化不建 `data/resources`、不改旧 `index.json`/旧文件，重复 init 不迁移不双写，public/route 由 verifyResource/claim 的 access 隔离，addUploaded 仍写旧 JSON；② 新库撤源/TTL 清理/下载后版本提交不复活；③ 真实 buildExpressionPlan→DeliveryRepository→deliverExpressionPlan：旧 route 表情经桥接 claim/verify/hydrate，发送文本后撤源使图片单元 `untrusted_media`（partial，账本仍只存 resourceId，无 base64）；合法新 public image 经 bridge 发送且 adapter 收到短时 `data:image`；④ fake fetch 拒绝 http/file/localhost/私网 DNS/超大/非图片，导出元数据无路径/正文。
- 本次实际运行（cwd 为任务目录，TMPDIR/TMP/TEMP 为任务 tmp，日志为绝对路径）：`node --test test/resources.test.js` 4/4 通过；`node --test test/stickers.test.js` exit 0；`node --test test/stage5-expression.test.js` exit 0；`node --check` 7 个改动 JS exit 0。未重跑 gateway-delivery/stage5-final 全套，未跑阶段末全量 `npm test`/`npm run check`，未连真实 QQ/NapCat/空间/provider 或真实 `data`；测试均为本批 tmp 与合成样本。真实安装版回执、真实旧库规模、真实网络下载与平台可见性未验证。命令、失败修正与过程偏差见同批 `self-test.md`；签名、字段、目录、版本、旧 owner 与 INPUT/GENERATION 接线见 `handoff.md`。

## S7B-INPUT：入站媒体事实、按需派生与 typed 确认/纠正（A3/A5）

- **默认关闭与显式配置**：新增顶层 `inputMedia`，`enabled/asr.enabled/vision.enabled` 默认均为 `false`。没有显式 `baseUrl`、`model`、`apiKey` 和 `priceMicrosPerRequest`（且配置价格时必须有 `budget.currency`）就不会发起付费请求；ASR/视觉不复用 `ai.apiKey`，也不读取平台 Cookie。`publicConfig`/配置导出继续遮掉嵌套 `apiKey`，保存其它配置不会清空已存的媒体 key（`preserveBlankSecrets`）。
- **入站事实**：`src/adapters/shared.js` 在既有 `text/attachments/links` 之外新增 additive `media`（最多 8 条），保留 image/record/video/file/forward 的类型、仅 HTTPS 且无凭据的 URL、清洗后的文件名与摘要；`src/adapters/onebot.js` 把它作为 `event.inputMedia` 传入 Engine。纯文字事件、旧图片直传和其他 Hub/来源权限不回归，adapter 不调用任何 provider。
- **按需派生**：只有已进入真实 OneBot route 的互动轮次，`InputMediaService.prepare` 才在 `inputMedia.enabled` 下登记受控资源并调用 provider；未 @/未选中的采集不逐条外发媒体。语音只接受带可核验 PCM WAV 头的音频（`src/resources/audio.js`，RIFF/WAVE、PCM、1–2 声道、8–96kHz、8/16/24/32bit、时长由 `dataBytes/byteRate` 计算），单条 ≤60s，未知格式/超限/下载失败给明确本地占位，不信任后缀、用户自报时长或模型猜测。图片每轮最多 2 张（旧 Engine 直传与新提取合计），provider 请求前才临时 hydrate；派生正文只保留有界文本，不写 URL 凭据、本地路径或二进制。
- **真实协议**：ASR 使用 OpenAI 兼容 `POST {baseUrl}/audio/transcriptions`，`multipart/form-data`（`file` + `model` + `response_format=json`，可选 `language`）；视觉使用 `POST {baseUrl}/chat/completions`，`chat/completions` 的 `image_url` data URL 与受约束提取提示，结果标注为“视觉提取/OCR”而非专用 OCR。响应只接受 JSON 且上限 512KiB；未知 provider usage 保持 `null`，不伪造 token/账单。
- **预算与晚到**：每次真实 provider 尝试只走一次 `BudgetService.run({bucket:"media"})`，`priceMicrosPerRequest` 配置时预留、缺失时按 unknown 处理；明确 4xx 未接受才释放，5xx/网络/超时保持 accepted/uncertain 预占。晚到结果先检查派生修订/来源仍在且未被撤源，否则写 `late`，不回写文本、不触发外发或稳定学习。
- **typed 确认/纠正入口**：Engine 在真实互动轮次、demo/无 AI key 早退之前识别以下 typed 命令（必须由原 route 的原 actor 发送）：`确认`/`确认这条`/`确认以上` 等，或 `#<派生ID> 确认`；纠正为 `更正：<新文本>`、`纠正：<新文本>`、`修正为 <新文本>`，也可前置 `#<派生ID>`。未带 ID 时必须回复原媒体消息（`replyToKey`），或在 `confirmWindowMs`（默认 30 分钟）内只有唯一候选；多条候选会列出 `#ID` 并拒绝猜测。跨 actor/跨 route 的显式 ID 一律当作找不到。
- **修订与失效**：确认只把该派生置 `confirmed` 并并集登记来源；纠正先递增 `revision`、使旧派生 `invalidated`、取消 pending job，再登记新的 `typed_correction` 修订（`status=confirmed`）；不会删除或改写原平台 typed 正文/附件 source。新修订继续受原媒体与纠正来源的受众/来源版本约束。来源失效/撤源/版本变化通过 `markStale` 置 stale 并取消 pending job，Engine 的来源快照不稳时仍走既有 `stale_sources`。
- **弱输入门**：未确认 ASR/视觉派生只进入本轮动态上下文（带“未确认/来源”标签），`turn.weakMedia=true`；工具 `remember` 与外发动作直接拒绝，`commitTurn`/`commitDeliveredTurn` 仍写真实 user/assistant 历史与已 sent unit、照常结算真实费用，但跳过 understanding、关系、conversationState 与自动记忆，避免沿 assistant 转述把未确认 ASR 洗成稳定证据。
- **兼容/限制**：未安装 decoder/新依赖，未新增 Web 表单；video 无协议不猜，仍只给占位。`src/storage/migrations/015-input-media.js` 新表 `input_media_derivations`/`input_media_jobs` 是独立 version 15，不改已提交的 014。真实 OpenAI/兼容 provider、真实 QQ/NapCat 媒体下载与时间轴、真实平台发送回执均未验证；测试为合成 WAV/PNG 与假 fetch/provider。A2 显式@去重已由 S7C 收敛到 SQL，但真实空间回执仍未验证。输入属 A3；A4 生成见下一节。

### 测试与证据

- `test/input-media.test.js` 9 个样本（全部通过）：配置默认关/显式价格与 key 校验；WAV 解析与 OneBot `media` additive/有界；provider multipart 与 `image_url` wire；受控 ASR 资源 weak→`#ID 确认`→`#ID 更正` 新修订与跨 actor 拒绝；未知音频/超 60s/晚到 accepted 不写 text；每轮 2 图上限且文本上限不关闭；预算 media 桶一次、usage null 不伪造、明确价格；真实 `commitTurn` 下弱媒体仍写 user+assistant 但 understanding/memory 为 0；typed 命令解析拒绝含糊自然语言。
- 实际运行（当时 cwd 与 TMPDIR/TMP/TEMP 均为任务目录；下列为等价的项目根目录命令，日志为开发时内部证据）：`node --test test/input-media.test.js` 9 pass/0 fail；新文件与 `src/engine.js`/`src/gateway/commit.js`/`src/index.js`/`src/config.js` 等 `node --check` exit 0。未跑全量 `npm test`/`npm run check`、未连真实 provider/QQ/NapCat/空间、未触碰真实 `data`。首轮失败与修复（DNS 私网拒绝后注入固定公网 lookup、store 事务同步、`#syncDerived` 解包 `{ok,value}`）见当时的内部自测记录；接口、行号与 GENERATION 接线见当时的内部交接记录。

## S7C-GENERATION：图像/TTS 生成、受控资源与聊天语音（A2/A4/A5）

- **默认关闭与显式配置**：新增顶层 `mediaGeneration`，`enabled`、`image.enabled`、`audio.enabled` 默认均为 `false`；`image`/`audio` 分别有 `baseUrl/model/apiKey/priceMicrosPerRequest/timeoutMs`，图像另有 `size`，语音另有 `voice/format/maxChars`。启用必须显式给出 `baseUrl`、`model`、非空 `apiKey`、非空单价，且 `budget.currency` 已配置；不复用 `ai.apiKey`、`inputMedia.*.apiKey` 或平台 Cookie。`publicConfig` 遮盖嵌套 key；保存其它配置时 `preserveBlankSecrets` 保留已存生成 key。当前只接 OneBot 渠道；官方 QQ 仍 textonly。
- **真实协议**：图像 `POST {baseUrl}/images/generations`，JSON `{model,prompt,size,response_format:"b64_json",n:1}`；只接受 `data[0].b64_json`，拒绝 URL 结果与重定向（`redirect:"error"`），单 JSON ≤16MiB、媒体 ≤8MiB。TTS `POST {baseUrl}/audio/speech`，JSON `{model,input,voice,response_format:"wav"}`；只接受 RIFF/WAVE PCM 字节，当前格式仅 `wav`，不装解码器、不接受 mp3/opus。provider 错误分类为 `not_configured/invalid_input/http_error/network_error/timeout/cancelled/invalid_response/response_too_large`。
- **最小持久任务**：`src/storage/migrations/016-media-generation.js`（version 16，不改 014/015）新增 `media_generation_tasks/media_generation_attempts/media_generation_usage`。任务在 provider 调用前创建并记 attempt；`requestId` 同一 task/attempt 唯一，重启只把 accepted 标 `unknown`，不会自动重发。4xx 明确未接受才失败/释放；网络、超时、5xx 保持 `unknown` 与真实费用语义，不伪造 usage/token；取消/晚到结果只记账，不登记资源、不进入后续回复。
- **预算一次**：每次真实尝试只经 `BudgetService.run({bucket:"media"})` 一次，显式 `priceMicrosPerRequest` 预留；成功按配置单价记 estimated 与实际金额；未知回执 `actualMicros:null`，不写 0。生成成功仍不等于平台 sent；发送回执只由 Delivery journal 在 adapter 成功返回后写。
- **资源与语音单元**：生成字节经既有 `ResourceRepository.register` 校验（PNG 图像或 PCM WAV 音频、route 可见性、当前 sourceKeys、TTL、受控文件），队列/历史/账本只保存 `resourceId`，发送前逐单元 `verifyResource` 再临时 hydrate；`ExpressionPlan` 新增 `audio` 单元、`image/audio` 的 resourceId-only 媒体条目，Delivery 对 image/audio 分别要求 `data:image/`、`data:audio/` 前缀；OneBot 新增 `record` 消息段（`base64://…`），官方 QQ 明确拒绝音频且仍只发文本。`delivery_units` 聊天 kind 加入 `audio`，self-message 回显仍按 route+bot+platform message id 关联，禁止把 poke/like/生成成功当聊天消息。
- **工具边界**：仅 OneBot、显式配置可用时向模型暴露 `generate_image` 与 `send_voice`；每次工具结果只回 `resourceId/kind/status`，不把二进制或 provider 账单塞回模型；用户未明确要求时不主动生成，生成成功只表示“将随本条回复发送”。
- **A2 显式@单权威**：`QzoneIntentStore` 的 `qzone_intents` 成为显式@去重唯一新写权威。协调器 `claimExplicitMention` 用 `qzone_comment:<account>:<owner>:<tid>:external` claim，旧 sent/unknown/legacy 行幂等阻断；`finishExplicitMention` 以 CAS 落 sent/unknown/failed/skipped/dry_run。`qzone-comments.handleMention` 不再读/写 `externalPosts` 作为去重前置，也不再写 `seenComments[_external]`；旧 JSON 只在真实发送后作为跟踪缓存更新，旧 `seenComments` 仍由协调器一次性导入 SQL。相同 route 的显式@仍复用父 work，避免父等子/子等父自锁。
- **测试与证据**：`test/media-generation.test.js` 新增 10 个样本全部通过（10/10，0 skip）：默认关 0 调用、缺 key/价格/币种拒绝、图像 wire+resourceId+单价一次+hydrate、TTS wav wire+PCM 元数据、400 释放、网络 unknown 不重启、取消晚到保费用不登记资源、预算拒绝 0 调用、坏字节 resource_rejected 保费用、accepted 重启变 unknown。受影响子集：A 105/105（gateway-delivery/delivery/persistent-delivery/stage5-expression/adapters/onebot-normalize/input-media/resources/stage4-generate/integration-wiring）；B 91/91（qzone-edge/qzone/qzone-comments/resource-closure/qzone-scenario/stage3-resource-producers，已含 A2 的 62 项，不另行相加）；C 107/107（core/read-engine/stage3-assembly/reply-flow/budget；其中 `test/budget.test.js` 的迁移版本断言同步为 1–16，不改 006 幂等语义）。相关源文件 `node --check` 均 exit 0。日志见同批 `self-test.md`。
- **限制与未验证**：真实 OpenAI/兼容 provider、真实计费与发票、真实 QQ/NapCat 语音发送、真实 Qzone 回执均未验证；测试为假 fetch、合成 PNG/WAV。当前图像只接受 provider 回传 PNG（声明的 `image/png`），JPEG/WebP 未验证；TTS 只接受 PCM WAV，`mp3/opus` 不猜。无真实异步 job 协议，因此不实现假轮询（同步任务只有 accepted/unknown，无 `poll` 假接口）；video 仍 unavailable。没有新增公开 fileserver、Web 表单或当时的第二阶段许可/推送。

## 交接与剩余未做

- Publisher 的 outbox 仍是正文/发布状态的唯一权威；SQL intent 只保存 locator 与 attempt 元数据。协调器通过同一个 `qzone.publish` 写入，不复制第二套正文或发布状态。
- Comments 的显式 @ 去重已由协调器迁入 SQL `qzone_intents`；`qzone-comments.json` 的 `externalPosts`/`seenComments` 不再是去重权威，旧 `seenComments` 仅由协调器一次性导入，`externalPosts` 只在真实发送/未知后作为跟踪缓存更新。
- 未实现/未验证：真实安装版 NapCat/QQ 空间验证、native feed/帖子 like/空间视频、真实 generation provider/计费/语音发送/平台回执，以及 `qzone.scenario` 的 Web 表单（与 `qzoneComments` 一样直接改配置后重启）。A3 的“旧表情独立权威 + 只读桥”、新资源库、发送前 hydrate、S7B-INPUT 的入站媒体/按需派生/typed 确认纠正、S7C 的图像/TTS 生成任务/聊天语音单元/A2 SQL 权威均已在代码与合成测试中就绪。
- 本批未联网核实新协议，也未修改 PRD、根地图、state 或测试脚本。

## FINAL-FIXES 定向修复（F1–F7）

- **修复范围与基线**：只改 F1–F7 及最小直接边界，不重跑阶段末全量/`npm run check`/第二review。修复前证据仍保留：777项/755通过/6失败/16跳过（16个为既有AI跳过）、check退出0、test_exit=1；真实provider/QQ/NapCat/空间仍未验证。上游三个任务产物未修改。
- **F1 旧迁移断言**：真实注册表为001–016（13 qzoneScenario、14 resources、15 inputMedia、16 mediaGeneration）。只把四个旧测试的期望/标题/计数同步到1–16：`test/access-lists.test.js`、`test/backup-restore.test.js`、`test/sqlite-storage.test.js`（主库与年库schema、重复打开计数）、`test/stage3-runtime-migrations.test.js`（标题恢复006–016全段）。保留空库建schema、重复打开幂等、备份恢复和迁移内容断言，无跳过或弱化；未新增017。
- **F2 受理/费用分类**：生成与输入provider不再用`retryable=false`等同“未受理”。新增显式`definitelyNotAccepted`：仅配置在调用前缺失、以及明确4xx（不含408/429）可释放预算；超时、取消、网络、5xx、200后正文解析/格式/超限失败都保持accepted-unknown，`actualMicros:null`，不伪造0。输入侧408/429改为`PROVIDER_FAILED`（accepted），调用前本地校验失败才释放。`BudgetService`原有确认未受理/不确定语义复用，未另建预算框架。
- **F3 全响应期限与有界正文**：生成provider的controller+timer+caller abort现在覆盖fetch头、状态检查和正文读取；输入provider同样覆盖正文。图片/语音JSON/媒体和输入文本改为流式累积，先按content-length再按累计字节设上界（生成16MiB/8MiB，输入512KiB），超限主动cancel reader；取消/超时会终止reader。生成响应已到头但正文被取消时归为`late`，仍按配置价记账、不登记资源；晚到真实结果不假放槽。
- **F4 弱输入生成硬门**：Engine把`inputMedia.prepare`的`weakMedia`传入`createToolRuntime`；`generate_image`/`send_voice`在能力、预算、provider调用前直接拒绝未确认ASR/视觉/转发派生，错误码`weak_media`。不是只靠提示词或只拦remember/planAction；已确认媒体与普通文本仍可生成。
- **F5 同轮未知不重复付费**：以宿主可信`turnId`（工具/Engine传入，或event.ledgerEventId兜底）为键；生成服务在创建task/预留预算/调用provider前查`media_generation_tasks`同route+turn+kind记录，pending/accepted/unknown/succeeded直接返回duplicate，不产生第二次付费尝试；新用户轮次可用新turnId重新申请。重启后accepted仍变unknown且保留turn_id，恢复不会自动重付。复用现有016表，无新迁移。
- **F6 显式@持久阶段**：`qzone_intents`新增`advanceExplicitMention`，在模型生成前持久`pending→generating`、在真实`addComment`前持久`generating→sending`；进程若在生成或发送阶段中断，恢复为unknown，不再评估/重付/重评；不同requester复用同一account+owner+post键，返回duplicate。旧sent/unknown/legacy导入、单一SQL权威、原受众与现有发送路径不变；状态冲突落skipped，不伪造成sent。
- **F7 服务级修正通过、真实入口仍partial**：`handleCommand`已不因旧转写为空拒绝明确更正，直接调用服务时可在旧ASR未settle前创建typed_correction。父抽验发现真实接收钩子`noteInbound`仍仅取消pending，测试直接调用`handleCommand`，未证明真实队列会提前保存新修订。因此不能宣称真实接收入口“无需等旧槽”；用户批准FINAL-F7-INGRESS补此接线，旧100项通过不等于此项已验收。晚到结果及费用、原source保留等既有约束不变。
- **修复后证据（只跑直接受影响子集）**：`node --test` 8文件（access-lists、backup-restore、sqlite-storage、stage3-runtime-migrations、media-generation、input-media、qzone-comments、qzone-scenario）→100 tests/100 pass/0 fail/0 skip，EXIT=0（`FINAL-FIXES/final-subset.log:618–625`）。新增样本覆盖5xx accepted-unknown、头后取消保费用、超限流有界、同轮duplicate、弱输入Engine零生成+确认对照、显式@恢复unknown不重评、在途ASR纠正先建修订且晚到不回写。9个改动源码`node --check` EXIT=0；修复过程首败与修复见`FINAL-FIXES/self-test.md`。
- **仍未验证/限制**：真实OpenAI兼容provider、真实计费/发票、真实QQ/NapCat语音发送、真实Qzone回执均未验证；测试全为假fetch/合成PNG-WAV/内存流。未跑全量777项与`npm run check`，未做第二review；真实进程崩溃恢复、真实网络中断和真实平台可见性仍属real-unverified。未新增依赖/公开fileserver/Web表单。
- **过程偏差（如实记录，不作为例外）**：本批使用过1次`wc -l`盘点四个测试行数、1次仅打印固定字符串的`node -e`、1次bash `grep`读自有测试日志；均未写项目源码、未读取真实data/密钥、未联网。所有命令cwd为FINAL-FIXES、TMPDIR/TMP/TEMP为其tmp、日志绝对路径。无访问/安全/权限拒绝。

## FINAL-F7-INGRESS 真实入口补验（1 个新增合成样本）

- **范围与身份**：用户批准总预算 8，只补 F7 真实接收入口；不新增第二 review、不重跑旧 100/313/777、不跑阶段末全量或 `npm run check`、无真实账号/provider。FINAL-FIXES 的 100 项通过仍是上一批记录，与本批 1 个样本分开统计，不合计为修后全量或真实平台通过。
- **生产入口接线**：`src/input-media/service.js` 新增并导出 `createInputMediaInboundHook`（:1047），真实 `src/index.js` 已 import（:59）、在真实 `readGate` 后构造（:1095）、并在 receive 的 ingress 采集、`hub.observeInbound` 来源登记、互动/暂停/canDeliver 门之后、`batcher.enqueue`/本地处理之前调用（:2468）。服务侧 `noteInbound`（:941）在拿到真实 access 时走 `#noteTypedRevision`（:980）：只读本地 SQL/来源表，不调 provider、不等待旧槽、不 AI、不外发；缺 access 时保留旧同步取消路径并返回取消计数，不回落 public/system 身份。`replaceWithRevision` 在同一事务内 invalidated 旧修订并 cancelled 旧 pending job；同一 typed 事件在 `handleCommand` 中经 `#isAppliedCorrection`（:788、:837–:848）幂等早返回，不重复建 revision、确认、学习或发送。
- **唯一新增样本**：`test/input-media.test.js:1017–1293`，test name `real receive hook applies typed reply correction before the old ASR settles`。装配真实 `SqliteStorage`/`Store` ledger/`IdentityService`/`SourceService`/`ListService`/`GovernanceHub`/`ReadGate`/`IngressService`/`ActionService`/`InputMediaStore`/`ResourceRepository`/`InputMediaService` 与生产入口工厂；假 WAV 下载、挂起 ASR provider、假 budget、固定一致时钟 `2026-11-15T00:00:00Z`；不启动 index 服务、无网络/DNS、无真实账号/provider。旧 ASR 真实占住 provider promise 时（provider 仍 1 次、settlement 尚未产生），经生产 hook 提交合法 typed reply 更正；release 前断言 r2 confirmed/typed_correction/text/媒体+typed 来源/旧 r1 invalidated/旧 job cancelled（:1199–:1230）；release 后断言 late 不回写、旧 text 仍 null、费用仍 5 微单位、provider 仍 1 次（:1260–:1269）；另在 release 前调用 Engine 所使用的同一服务命令路径消费更正，只返回已应用修订，仍 2 条派生、无额外 revision/provider（:1238–:1257），不等于完整 Engine/index 进程或真实路由槽争用演练。
- **命令与结果（当时 cwd 为 FINAL-F7-INGRESS，TMPDIR/TMP/TEMP 为其 tmp；下列为等价的项目根目录命令，日志为开发时内部证据）**：`node --check` 改动源与测试三文件均 EXIT=0（`logs/node-check-service.log`、`logs/node-check-index.log`、`logs/node-check-test.log`）；`node --test --test-name-pattern "real receive hook applies typed reply correction before the old ASR settles" test/input-media.test.js` → 1 test/1 pass/0 fail/0 skip/EXIT=0，duration_ms 247.3（日志为开发时内部证据，未随仓库提供）。只证明该选中样本。
- **初败与修正**：新增样本首次执行即通过，无初败；三份改动/新增 JS 首次 `node --check` 均 EXIT=0。
- **过程偏差（如实记录）**：本批在自有任务目录用过 1 次 `ls`、1 次对自有 node-check 空日志 `wc -l`、1 次 `tail` 自有用例日志；均未读取/写入项目源码正文、未触真实 data/凭据/网络。无访问/安全/权限拒绝。
- **仍未验证/限制**：`canCollect: () => true` 只表示采集门已授权，未覆盖采集拒绝分支；真实 index 进程未启动，hook 实调证据是源码行；平台 WAV/provider/budget 均为假，真实 OpenAI 兼容 ASR/计费/网络中断/QQ/NapCat/平台回执未验证；`ActionService` 按真实模块构造关闭但未执行平台动作。完整初败/偏差/限制与 changed_paths 见当时的内部自测与交接记录（未随仓库提供）。
