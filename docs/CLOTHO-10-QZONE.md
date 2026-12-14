# CLOTHO 10-Qzone：空间动态、帖子点赞与评论/发布衔接

本文件记录附件 `10-Qzone` 在现有 bot-clotho 代码树中的服务层实现边界、状态语义、受众/睡眠门与验收结果。

- 任务：T10｜锚点：A10｜角色：implementer
- 目标路径：`/home/kerze/bot/qqbot_kerzeftu`
- 本次只补齐空间服务层与既有 Edge 的归一化适配；不实现真实平台新协议，不替换现有发布/评论驱动，不触碰真实账号、`data/`、`napcat/`、`.env`、Cookie、凭据、网络或生产实例。
- 新增能力开关默认关闭；本任务不新增开关接线（场景调度器/配置不在写范围）。

## 1. 交付文件与边界

新增：

- `src/qzone/space-store.js`：SQLite 增量仓储，复用既有 `qzone_intents`/`qzone_attempts`（013 迁移），懒创建 `qzone_feed_cursor`、`qzone_post_state`、`qzone_comment_state`。不保存帖子/评论正文、草稿、Cookie 或账号凭据，只保存稳定 locator、受众版本、决策、状态与协议回执摘要。
- `src/qzone/space-service.js`：`QzoneSpaceService` 与 `createQzoneSpaceService`；按账号串行队列，协调 Edge 读写与本地状态。
- `src/edges/qzone-space.js`：`QzoneSpaceEdge`/`createQzoneSpaceEdge` 适配既有 `QzoneEdge` 或假 Edge；只归一化能力与返回结构，不新增协议。
- `test/clotho-10-qzone.test.js`：假 Edge + 临时 SQLite 的定向测试。
- `docs/CLOTHO-10-QZONE.md`：本说明。

模块头已显式声明边界：真实协议的 feed/postLike 不可用；`send_like` 是 QQ 账号赞，绝不注册为 `space.postLike`；真实 `QzoneWebClient.replyComment` 存在失败回退顶层评论的路径，适配层在底层未显式声明 `strictReply` 时把楼中楼回复标记为 `strict_parent_reply_unverified`，并传 `fallbackToThread:false`。

## 2. 数据与游标

- `qzone_feed_cursor(account_id, feed_kind, target_key, cursor, initialized_at, last_poll_at, last_success_at)`：按账号与流（`feed` / `authorPosts` + owner）独立推进。
  - 首次读取以当前时间建立 `initialized_at`；更早的帖子只展示，不补赞。
  - 仅读取成功且完成本页登记/去重后推进游标；读取异常停在原游标。
  - 没有稳定下一页游标（`cursorStable=false` 或缺失）时保持原游标，按服务端时间回看窗口 + `postKey` 去重；回看默认 24h，可配置 1–168h。
- `qzone_post_state(account_id, owner_id, post_id, ...)`：前三项唯一；记录 `first_seen/posted_at/audience_rev/audience_kind/like_decision/like_decision_reason/like_state/like_reason/like_intent_key`。
  - 帖子缺少稳定 owner+postId 时只展示（`stableId=false`），不写入、不作为写入目标，也不以内容哈希代替 ID。
  - 同一帖子在 feed 与 authorPosts、重复 tick、重启后只算一次 seen；已做过的本地点赞决策不重抽。
- `qzone_comment_state(account_id, owner_id, post_id, comment_id, ...)`：以 `postKey + commentId` 识别，另存 `parent_comment_id`、`root_comment_id`、受众版本与状态。
- 意图/尝试：写入动作在调用前落 `qzone_intents`（`qzone_space:*`）与 `qzone_attempts`；状态沿 `pending → sending → sent / failed / unknown` 记录。启动恢复只收敛 `qzone_space:*` 的未完成意图为 `unknown`、`calling` 状态为 `unknown`，未调用候选取消（`restart_before_call`），不重发、不改写其他场景记录。

## 3. 服务 API 与门

`QzoneSpaceService` 可注入 `storage/store`、`edge`、`now`、`isAwake`、`canUseAccount`、`authorAllowed`、`audienceAllowed`、`decideLike`、`lookbackHours`、`maxNewLikesPerRound`（默认 1，0 表示只登记候选不调用）。

- 读：`fetchDetail()`、`pollFeed({feedKind, targetKey, ownerId, limit})`、`syncComments()`、`status()`。
  - `pollFeed` 先过账号与睡眠门；睡眠时返回 `deferred/asleep` 并取消未调用候选。读取异常返回 `error` 且 `cursorUnchanged:true`。
  - 新帖依次检查时间窗口/初始化前、受众未知、受众权限、作者权限，再由本地 `decideLike` 一次选择 `like|skip`。`like` 仅生成候选；真正调用前再过账号、睡眠、过期、受众版本/权限、作者、详情（若可用）与「当前账号已赞」门。
  - 平台返回明确已赞（`likeStateKnown && likeState`）时只读取消（`already_liked`），不点赞。
- 帖子点赞：`likePost()`，只能跟进已存在且本地决定为 `like` 的候选，不绕过决策。
- 评论/回复：`commentOnPost({requestId, ...})` 以稳定 requestId 幂等；`replyToComment({targetCommentId, ...})` 在调用前重新读取评论树，核对目标评论、父链、父子/根 ID 与受众版本；父评论消失或父链断裂时取消（`parent_comment_missing`）且绝不回退顶层评论（`addComment` 不会被调用）。
- 发布：`publish({requestId, content, images, audience|ugcRight, targetUins, sourceAudience, expiresAt})`
  - 受众未知、能力未声明的可见范围、指定好友端不支持、`sourceAudience` 比目标更受限（会扩大可见范围）、`audience` 与 `ugcRight`/`targetUins` 冲突时，全部在 claim/调用前 `blocked`。
  - 图片与文字能力分别检查；过期不发布。
  - 稳定 requestId 幂等；`unknown` 重启后仍返回原事实，不重发。
- 状态：`status()` 返回各模块 `declared/available/reason/transport/configuredBy/policyAllowed`、发帖可见范围能力、帖子统计（seen/已赞/未知/失败/取消/跳过及原因）与评论统计、最近不可用原因。

### 显式结果

- 成功需 Edge 明确成功（或携带真实回执 ID）；空回执/歧义回执按 `unknown`。
- 未声明或未验证的能力返回 `unavailable` 并带原因，不调用 Edge；关闭新增能力（无 feed/postLike 能力）不影响既有评论/发布。
- 重复请求返回 `duplicate` + 原结果；`unknown` 不因重复 tick、重启、父节点变化或受众变化而重发。超时/异常是否歧义由 Edge 的 `isAmbiguousFailure` 与 `dispatched` 标记共同判定；已调用但无法确认结果的一律 `unknown`。

## 4. 真实平台状态

- 未读取或依赖真实 QQ 空间动态流/帖子点赞协议；真实 `QzoneEdge` 的 `feed`/`postLike` 保持不可用（`no_verified_feed_protocol`、`send_like_is_account_like_not_post_like`）。
- 真实 `reply` 因无法证明失败不会回退顶层，保持 `strict_parent_reply_unverified`；既有顶层评论与图文发布驱动保持原能力。
- 真实平台、真实账号、页面呈现与配置接线**均未实测**，按 `unknown` 对待；本交付只证明假 Edge 下的接线、门与幂等语义。

## 5. 定向验证

命令（固定工作目录前缀，仅自有测试与语法检查）：

```bash
cd /home/kerze/bot/qqbot_kerzeftu/.harness/runs/clotho-development-v1.0/T10 && \
  export TMPDIR=/home/kerze/bot/qqbot_kerzeftu/.harness/runs/clotho-development-v1.0/T10/tmp \
         TMP=/home/kerze/bot/qqbot_kerzeftu/.harness/runs/clotho-development-v1.0/T10/tmp \
         TEMP=/home/kerze/bot/qqbot_kerzeftu/.harness/runs/clotho-development-v1.0/T10/tmp && \
  node --check /home/kerze/bot/qqbot_kerzeftu/src/qzone/space-store.js && \
  node --check /home/kerze/bot/qqbot_kerzeftu/src/qzone/space-service.js && \
  node --check /home/kerze/bot/qqbot_kerzeftu/src/edges/qzone-space.js && \
  node --check /home/kerze/bot/qqbot_kerzeftu/test/clotho-10-qzone.test.js && \
  node --test /home/kerze/bot/qqbot_kerzeftu/test/clotho-10-qzone.test.js
```

结果：语法检查 4/4 通过；定向测试 12/12 通过（0 失败、0 跳过）。用例覆盖见 `T10/self-test.md`。

## 6. 已知限制与后续接线

- 未修改场景调度器、配置/开关、控制台页面或迁移文件（均不在本任务写范围）；服务层可由后续任务注入真实场景，但当前运行实例不会自动启用新能力。
- 新表通过构造/`init()` 的 `ensureSchema()` 懒创建，部署前需确定调用时机；不新增迁移。
- 「每轮最多一条新赞」中的候选可能因分页游标前进而停留到后续轮次/过期；额度用尽时不调用 Edge，不生成模型调用。
