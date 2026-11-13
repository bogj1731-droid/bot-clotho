# 阶段 7：QQ 空间统一 Edge 与场景生产（S7A-EDGE / S7A-SCENARIO）

本文件记录阶段 7 两批（S7A-EDGE 锚点 A1/A5，S7A-SCENARIO 锚点 A2/A5）的实现边界。A1已交付；A2的协调器/SQL轮询交接已接线，但显式@仍写旧JSON去重，旧状态单权威验收尚未完整达成，暂保留partial并传给后续/阶段末定向收敛，不把105/105当全阶段通过。资源、输入、生成仍未实现。

A2相关子集105/105（17新增+88既有），8源文件语法通过；无阶段末全量/真实账号或provider调用。过程偏差为只读shell tail/grep与一次node-e方法名诊断，违反工具读取约束但无项目命令写入、权限拒绝或绕权；不把它作为后续例外。状态分三层：

- **代码就绪（code-ready）**：`src/edges/qzone.js` 是现有发布与网页读评的唯一平台 Edge；Publisher、Comments、index 已实际消费它。
- **合成验证（synthetic）**：仅用假 OneBot / 假 fetch 的 `node:test` 样本验证，未连接 QQ、NapCat、空间或任何 provider。
- **真实未验证（real-unverified）**：没有在安装版 NapCat 或真实 QQ 空间上发过帖子、评论，也没有验证真实 `get_cookies`、网络回执或账号可见范围。能力矩阵中的 `installedVerified` 固定为 `false`。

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

## 交接与剩余未做

- Publisher 的 outbox 仍是正文/发布状态的唯一权威；SQL intent 只保存 locator 与 attempt 元数据。协调器通过同一个 `qzone.publish` 写入，不复制第二套正文或发布状态。
- Comments 的显式 @ 路径仍使用旧 JSON 去重，未迁入 SQL；自帖轮询已停用旧 timer。旧 `qzone-comments.json` 仍可能由 @ 路径与 activity 更新，但不再作为自帖评论的生产去重来源。
- 未实现：真实安装版 NapCat/QQ 空间验证、native feed/帖子 like/空间视频、A3/A4 资源/ASR/媒体、`qzone.scenario` 的 Web 表单（与 `qzoneComments` 一样直接改配置后重启）。
- 本批未联网核实新协议，也未修改 PRD、根地图、state 或测试脚本。
