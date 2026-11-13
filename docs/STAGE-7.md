# 阶段 7：QQ 空间统一 Edge（S7A-EDGE）

本文件记录本批（锚点 A1/A5）的实现边界。状态分三层：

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

## 交给 A2 的接口与未做事项

- A2 应消费 `createQzoneEdge` 的 `capabilities()`、`publish()`、`ensureSession()`、`fetchMoods()`、`fetchPost()`、`fetchCommentTree()`、`addComment()`、`replyComment()`；需要逐操作判断 `available`，不得对 unavailable 的 feed/like/video 造调用。
- `publish` 的参数是 `{ content, images, ugc_right, target_uins }`；source/route/parent/audience 快照仍由 Publisher 层负责，不在 Edge 内嵌套 Hub work。
- 网页请求的 timeout 由 `QzoneWebClient` 的 `AbortSignal.timeout(15s)` 控制，`createQzoneEdge` 可透传 `timeoutMs`；native `send_qzone_msg` 无独立 signal 参数，依赖 OneBot adapter 的超时/错误码，A2 需在 attempt 层记录。
- 自帖评论轮询仍无 source ids（本批未做），A2 需补最小来源；Autonomy→Publisher 独立同 route 候选的嵌套风险也留给 A2 决策，本批未新增层。
- 未实现：A2 候选/SQL、A3/A4 资源/ASR/媒体、真实账号验证、native feed/帖子 like/空间视频、真实 `send_qzone_msg` 安装版回执验证。本批未联网核实新协议，也未修改 PRD、根地图、state 或测试脚本。
