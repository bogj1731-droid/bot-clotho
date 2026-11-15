# 阶段 6：可信初见、群参与与统一回访（A1–A5完成）

> 本文是阶段6当批记录，保留当时的实现、验证与限制；后续阶段已改变部分边界。当前框架名为 bot-clotho（内部默认人格仍为 Alice），现行使用与维护见 [README](../README.md) 与 [维护指南](MAINTENANCE.md)。文中提到的开发时内部日志/自测记录未随仓库提供；涉及许可与 push 的表述均为当时状态。

## 当前状态

阶段6在已确认的实现与合成验证范围内完成。四批实现与一次定向修复均已原生退出；下列全量与修后子集证据分开记载，真实平台/进程崩溃仍未验证；许可任务当时暂停，未 push。

- **A1（可信初见与至多一次欢迎）已完成**：真实 `friend_add` 与 bot 自身
  `group_increase` 通知经 OneBot 归一化、窄信任采集、持久生命周期与
  Stage3Hub/actions 候选，最终以本地人格模板生成 `ExpressionPlan` 并走既有
  gateway 投递；真实 sent 单元写 assistant-only 引用与 `activity.noteBot`。
- **A2/A3（合法群观察、兴趣接话与安静冒泡）已完成**：只有已获 `collection`
  授权并已成功登记来源的群消息才进入本地有界统计；默认**全部关闭**。
  兴趣接话与冒泡只使用内部 synthetic 场景事件构造未 @ 资格，不能靠用户
  载荷伪造 `mentionedSelf`，`collection` 本身也不授予互动资格。
- **A5（真实接线）已完成**：normalized notice → Hub 场景 → actions →
  gateway → 既有 delivery unit/attempt，未新增平行正文/预算/资源权威。
- **A4的C部分（统一回访/收尾）与D晚安均已接线，并完成阶段末定向修复**：回访时间只来自已有明确时间语义与本地
  24 小时时/分规则，非法或歧义时本地放弃；删除独立 `needs_time` 解析 AI 与
  发送前 check AI；创建时一次性固定 `dueAt`/`expiresAt`（默认到期后 30
  分钟），作息只在创建时顺延一次，执行迟到不续命。`sending` 恢复为
  `unknown`，旧 `needs_time`/`resolving` 本地过期，不重新付费求时间。
  验收证据仍只是受影响子集，不是全量通过。
- **A5的A–D批接线与阶段末定向修复已完成**：新增
  `src/hub/scenarios/scenario-scheduler.js`，生产环境只有一个 60 秒 tick
  owner，注册 `follow-up`/`idle-exit`/`group-participation`/`goodnight`；旧
  `FollowUpScheduler.start()` 不再自建 interval，`onTick` 传入被移除。
  Autonomy/QZone 保留各自既有 timer 与外部契约，不被误停或双触发。
  真实回访仍经 `Stage3Hub`/actions/唯一 gateway，只有 gateway `sent` 才写
  assistant-only 历史并 `activity.noteBot`。阶段末只跑受影响子集（见证据节），
  未重跑全量。
- **阶段末状态**：FINAL-FIXES 修改前的全阶段一次现有 `npm test` 为 726 项/700 通过/10 失败/0 cancelled/16 skipped，`npm run check` 退出0。唯一定向修复批次只修 F1–F5：①旧迁移/配置/回访测试契约收敛到 001–012 与固定窗口；②`replyFlow.processEvent` 对可信 self/bot 事实硬拒，名单受限但合法采集的直接危险仍走本地 0 AI 支持；③场景排队期保持可取消、`beforeSend` 才 CAS `sending`，在途传输只等真实 settle；④晚安 sent/unknown 后显式 merge 按当前 `platform_links` 同周期去重且不重置全局名额；⑤群自身禁言/整群禁言/自身离群三态持久化，只有对应解除或真实重新入群恢复。修后只跑 11 个受影响文件 154 项全绿，未重跑全量，不把子集绿冒充全量通过，也不做第二 review。
- **D（睡眠周期/偏好/晚安）已接线并完成阶段末边界修复**：`RhythmService` 在原有
  `rhythm_days` 持久计划上生成稳定 `sleepCycleId`（按 persona/时区/当晚
  `sleepAt` 派生，重复 `ensureDay`、普通重启与跨午夜不重算）；新增
  `goodnight_claims` 原子预占内部身份 + 周期，生成/发送前先占坑（排队期
  保持 `pending`，真正传输边界才 CAS `sending`），同一周期
  最多 3 个不同内部身份，同一内部身份跨平台至多一条有效晚安；`sent`/
  `unknown` 保留 claim，过期/重启不补投。显式 Identity merge 后按当前
  `platform_links` 身份匹配既有 claim，同周期不重复；split 移动 link 后旧
  claim 不会被盲迁。候选只来自最近 24h「真实用户事件
  + 之后真实 `sent` 单元」的既有私聊 route，且关系 closeness ≥ 70、显式
  `contactPreference=welcome`；晚安窗口只落在原 `preparing_sleep` 最后
  ≤15 分钟且不超过原 `sleepAt`，纯本地模板 0 AI。新增私聊
  `/晚安偏好` 命令作为可信写入口（welcome/neutral/avoid，未知视为
  neutral，群聊不生效）。
- 主动初见、兴趣接话与冒泡**默认关闭**。关闭时被动 @、普通消息、好友申请
  处理保持原行为；已启用的回访仍按 `followUp.enabled` 工作。
- 本批证据：新增 `test/follow-up-window.test.js` 7 项；更新
  `chat-exit`/`chat-activity`/`follow-up` 受影响断言；相关既有小集
  `integration-wiring` 9 项、`server` 19 项、`group-participation` 11 项
  （FINAL-FIXES 后同一文件 13 项）、`support-debug` 10 项、
  `gateway-interactions` 3 项全绿。`follow-up.test.js`
  3 过 / 16 个已删除 AI 契约用例显式 skip（数量不累加为新覆盖）。
- 操作偏差：S6B 两次用 shell `grep` 读取源码；S6C 仍多次使用 shell
  `sed`/`grep` 读源码，违反工具读取纪律（自测记录第83–89行已披露）。
  FINAL-FIXES 又两次用 shell `grep` 管道读目录/日志，并三次执行只读占位
  `node -e`（无输出、无文件效果）；同样在 `FINAL-FIXES/self-test.md` 披露，
  不冒充完全合规。无权限拒绝。许可调整当时暂停，未 push。
  C 的精确命令、退出码与失败修复见其内部 `self-test.md`。

## 配置

`data/config.json` 顶层 `firstContact`：

| 键 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `false` | 布尔 | 总开关；关闭时不形成任何初见候选 |
| `waitMs` | `5000` | `0..60000` 整数 | 好友建立/自身入群后的等待时间；等待内用户先说话则取消独立欢迎 |
| `ttlMinutes` | `30` | `1..120` 整数 | 等待结束后的有效期；过期不发送、重启不续命 |
| `groupGreeting` | `false` | 布尔 | 是否允许 bot 自身入群时发群欢迎；工作通知群建议保持关闭 |

模板可选配置在 persona 包（`persona.package` 指向的 JSON）或 fallback 文件的
`firstContactTemplates` 字段：

```json
{
  "firstContactTemplates": {
    "friend": ["刚加上好友，先打个招呼吧。你最近在忙什么？"],
    "group": ["刚进群，先冒个泡。大家在聊什么？"]
  }
}
```

约束：只允许 `friend` / `group` 两个键；每类最多 6 条；每条 1..80 字符；
纯文本，不允许换行或 `{}` 占位符；不执行任何脚本/表达式。缺省或非法时使用
`src/hub/scenarios/first-contact.js` 内置兜底池（friend/group 各 3 条）。

## 晚安配置

`data/config.json` 顶层 `goodnight`（默认关闭，没有 Web 表单）：

| 键 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `false` | 布尔 | 总开关；关闭时 `tick()` 直接返回 `disabled` |
| `windowMinutes` | `15` | `1..15` 整数 | `preparing_sleep` 内允许执行的尾部窗口；实际截止取 `min(now+window, sleepAt)` |
| `recentExchangeHours` | `24` | `1..24` 整数 | 只认这段时间内「真实用户事件 + 之后真实 `sent` 单元」的交流 |
| `minCloseness` | `70` | `1..100` 整数 | 关系 close 下限，复用 `relationships.closeness` |
| `maxIdentitiesPerCycle` | `3` | `1..3` 整数 | 同一 persona/睡眠周期最多不同内部身份数（跨平台合计） |
| `maxCandidates` | `8` | `1..16` 整数 | 每次 tick 最多评估的真实私聊候选数；仍只发送原子预占成功者 |

晚安模板在 persona 包（或 fallback 文件）的 `goodnightTemplates` 字段，纯
本地文本：最多 8 条、每条 1..80 字符、不允许换行或 `{}`；与
`firstContactTemplates` 不同，晚安只有这一层平铺数组。缺省/非法时使用
`src/hub/scenarios/goodnight.js` 的内置 4 条兜底池，不调用模型。

偏好写入口只接受真实私聊 `/晚安偏好`：

```text
/晚安偏好 欢迎      # welcome：允许主动晚安
/晚安偏好 一般      # neutral：默认，未知历史值也归一为 neutral
/晚安偏好 不要      # avoid：不主动晚安
/晚安偏好 查看      # 只读当前值
```

命令只解析固定词表，`welcome` 必须由用户显式输入，不能由客气话、人格或
AI 推断；群聊、网页本机、非 onebot/qq 私聊不匹配。写入复用
`relationships.contact_preference` 与 `relationship_changes` 幂等来源，回复
走既有控制面 `binding-commands` 的静默发送，0 模型、0 历史。

## 群参与配置

`data/config.json` 顶层 `groupParticipation`（默认全部关闭；没有 Web 表单，
修改后重启 Alice）：

| 键 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `false` | 布尔 | 总开关；关闭时合法群消息也不形成群参与候选 |
| `interestReply` | `false` | 布尔 | 子开关：与人格公开偏好/观点有本地词面重合时生成兴趣接话候选 |
| `bubble` | `false` | 布尔 | 子开关：安静群达到阈值时生成一条独立冒泡候选 |
| `purposes` | `{}` | 最多 200 条 | route ID 或群号 → `chat`/`work`/`quiet`；显式用途优先于启发式 |
| `windowSeconds` | `600` | `60..1800` | 统计窗口；已有样本最多保留 `maxSamples` 条 |
| `maxSamples` | `200` | `20..500` | 每个 route 的有界样本上限；只存时间、是否确认 bot、长度、工作词 |
| `minHumanMessages` | `3` | `1..20` | 冒泡所需窗口内人类消息数 |
| `botShareLimit` | `0.5` | `0..1` | 确认 bot 发言占比达到该值即视为机器人多、倾向安静 |
| `interestCooldownMinutes` | `60` | `0..1440` | 兴趣接话冷却 |
| `interestMaxPerDay` | `3` | `0..10` | 每 route 每日兴趣接话候选上限 |
| `bubbleQuietMinutes` | `5` | `1..120` | 距最后一条群消息至少安静多久才允许冒泡 |
| `bubbleCooldownMinutes` | `120` | `5..1440` | 冒泡冷却 |
| `bubbleMaxPerDay` | `2` | `0..10` | 每 route 每日冒泡候选上限 |

允许 route 复用 `collection.routes` 的五元组，不能给 collection 增字段。
显式用途优先；没有显式用途时，只有样本足够（≥8 条）才用局部启发式推断
`work`/`quiet`，信息不足保持安静（`unknown`）。统计只来自已成功登记来源的
合法采集消息，不扫成员、不拉历史、不逐条调用模型。

## 回访配置

`data/config.json` 顶层 `followUp`（沿用既有键，新增 `expiresMinutes`；没有
Web 表单，修改后重启 Alice）：

| 键 | 默认 | 范围 | 说明 |
| --- | --- | --- | --- |
| `enabled` | `true` | 布尔 | 回访总开关；关闭时新终止不再形成 scheduled 候选 |
| `minMinutes` | `5` | `5..10080` 整数 | 合法建议的最小提前量 |
| `maxMinutes` | `1440` | `5..10080` 整数 | 合法建议的最大提前量，且不得小于 `minMinutes` |
| `quietHours.start` | `23` | `0..23` 整数 | 本地安静时段起点（含） |
| `quietHours.end` | `8` | `0..23` 整数 | 本地安静时段终点（不含） |
| `timezone` | `Asia/Shanghai` | 非空字符串 | 本地时间、作息和安静时段使用的 IANA 时区 |
| `retryDelayMinutes` | `5` | `1..60` 整数 | 窗口内失败后的下一次尝试间隔；不会越过固定窗口 |
| `expiresMinutes` | `30` | `1..1440` 整数 | 创建时一次性计算：`expiresAt = dueAt + expiresMinutes` |

时间语义：只接受终止判断已经给出的合法 `followup_minutes`（`minMinutes..
maxMinutes`）和明确成因；其余一律本地放弃，不调用模型重选时间，也不在后台
重问。`dueAt` 与 `expiresAt` 在创建时一次写入状态文件；创建时若落在安静
时段，只顺延一次到安静时段结束。执行时若已过期、处于睡眠/安静时段、paused、
takeover、来源失效或 access 不可用，则本地标记 `expired`/`skipped`，不滑动
续命、不排队到醒来补发。

## 可信入口与幂等

- 只认两类事实：
  - `friend_add`：真实好友建立通知；好友申请的 `approved` 仅代表申请处理成功，
    **不**形成初见。
  - `group_increase` 且 `user_id` 确为 bot 自身；普通成员入群在归一化层丢弃。
- 申请批准、群邀请、普通成员入群、旧通知（无法证明新建立）都不进入。
- 强平台 ID（`notice_id`/`message_id`）优先；缺失时依赖持久生命周期
  `first_contact_lifecycle` 的 `UNIQUE(kind, route_id, subject_key)` 与来源键
  做至多一次判定，不使用 `now`/随机数/epoch+sequence 伪造强去重。
- 重放/重加/重启：已有生命周期行返回 `duplicate`；重启把 `pending` 标记为
  `cancelled(reason=restart)`、把 `sending` 标记为 `unknown(reason=restart_inflight)`，
  不续期、不自动补发。
- 来源快照在通知到达时捕获（`sources.observe` + `sourceSnapshot` + `readGate.access`），
  等待和发送阶段不重新捕获，避免 timer 回调把失效来源“洗白”。
- 发送前经 `deliverPreparedPlan` 的每单元复核：暂停、会话禁止、takeover、
  access 版本、来源有效性；任一失败按 `suppressed` 记录。

## 行为边界

- 等待期内真实用户消息（`interactionEligible !== false`）按 route 取消 pending；
  已 `started` 的传输不会被打断，结果按 `sent`/`failed`/`unknown` 真实结算。
- bot 自身被禁言/离群/群关闭通知（`group_ban`/`group_decrease` 且
  `selfAffected`）取消同 route pending 初见，不发送。
- sleeping/paused/takeover/平台不可用/恢复治理未完成时不主动发送；睡觉期间
  不排队到醒来补发。
- 本地模板选择不调用 `Engine.handle`，不产生模型消息；`stats.chatCalls = 0`。
- 只有状态为 `sent` 且拿到真实投递 `unitId` 才写 assistant-only 历史与
  `activity.noteBot`；`unknown` 既不当作已发生也不自动重发，不写历史/活动。
- 默认不做成员扫描、不拉群历史、不逐条群消息 AI；群欢迎只看当前可信入群事实。

## 群参与行为边界

- 观察入口在 `index.js` 的消息分支：`ingress.accept` 成功、`observeInbound`
  成功之后、普通互动资格提前 `return` 之前调用；没有合法来源键就不形成候选。
- 资格分离：`collection` 只决定“可采集”，不等于“可互动”。未 @ 兴趣/冒泡
  必须同时满足显式 `groupParticipation` 开关、子开关、处理 route 命中、
  当前政策未暂停，并且事件是**内部 synthetic**（`fact.direction="out"`、
  `metadata.selfMessage=true`、`senderId` 为当前 bot、带
  `groupParticipation.source="group_participation"` 标记）。用户消息伪造
  `mentionedSelf` 不会获得资格。
- 候选与执行分离：`observe` 只更新内存统计并挂 pending；`tick` 至少等一个
  结算窗口（30s）后才通过 `Stage3Hub.runWork(type="group_participation")`
  走既有 actions/预算/gateway。已启动的真实传输不强行取消，按
  `sent`/`failed`/`unknown` 真实 settle。
- 0 AI 模板：最终内容由本地短模板生成，`buildExpressionPlan(maxUnits:1)` +
  既有 `deliverPreparedPlan`；不调用 `Engine.handle`，不占生成预算。兴趣
  模板只含人格公开词，不复制用户正文，不把群消息写成 user 历史。
- 真实 `sent`（或 `partial` 且拿到最近单元 `unitId`）才写 assistant-only
  历史并 `activity.noteBot`；`suppressed`/`failed`/`unknown` 不写历史、
  不 noteBot、不自动重发，也不记为“用户冷落”。
- 取消：任何新群消息使冒泡 pending 作废；同一 actor 的补充取消其兴趣
  pending；跨 actor 只有在 `replyToKey` 指向旧来源且文本含有限纠正词
  （不是/不对/说错/纠正/其实/错了/误会/别听）时才取消对应候选，普通讨论
  不无限推迟。自身禁言/自身离群/群关闭取消 pending，并把三种来源分别持久为
  `group_participation_state.self_banned` / `whole_banned` / `left_group`
  派生位；普通成员禁言/退群不影响本 route。自身解除只清 `self_banned`，
  整群解除只清 `whole_banned`，整群解除不能洗白仍有效的自身禁言；重启从
  SQLite 恢复同一状态并继续抑制候选。只有对应解除或真实自身重新入群恢复，
  恢复后只对新消息生成新候选，不重放旧稿。
- 无回应只降低后续主动意愿/维持冷却，不追问、不补投；没有真实回执不宣称
  成功。autonomy/QZone 的既有 timer 未被改动。

## 回访、收尾与恢复

- **唯一调度 owner**：`ScenarioScheduler` 每 60 秒并发调用已注册 producer
  （`follow-up`、`idle-exit`、`group-participation`），单个 producer 失败只
  记录、不阻塞其他场景；`start()` 立即执行一次，`stop()` 清 timer 并等待
  in-flight 结束，注册信息保留以便再次 `start()`。生产装配在 `src/index.js`
  的启动/关闭段；没有为回访新增第二个永久 interval。
- **收尾候选**：`ChatExitManager`/`IdleExitScheduler` 只产生“已终止 + 合法
  建议时间”的候选并直接写入固定窗口，不再调用 `onNeedsTime` 时间解析模型；
  没有合法建议时标记 `skipped`（`invalid_followup_minutes` 或
  `idle_timeout_no_local_follow_up_time`），不猜测。
- **执行顺序**：`FollowUpScheduler._process` 先校验过期窗口，再按作息/安静、
  ready、route、activity/takeover/care、来源与 access 顺序本地核验；随后
  `claimFollowUp` 持久写入 `sending`（进程重启后只会恢复为 `unknown`），
  才调用既有预算内的正常内容生成一次；发送前再次核验窗口、live 状态、
  `readGate.access` 与持久化来源快照是否仍为当前版本。
- **回执语义**：gateway `sent`（或 `partial` 且拿到最近 `unitId`）才
  `store.append` 一条 assistant-only 历史并 `activity.noteBot`；
  `unknown` 标记 `unknown`、不写历史、不 noteBot、不自动重发；`failed` 只在
  固定窗口内按 `retryDelayMinutes` 重试，不越过 `expiresAt`。
- **取消**：新用户输入经既有 `chatExit.clear` 使旧 pending 失效；来源撤回
  （recall）调用 `cancelForSource`；debug 失效按 route/global 调用
  `cancelForRoute`/`cancelAll`；takeover 的 `engage()` 在接管时取消同 route
  回访。取消只影响未开始的候选，已提交模型/在途传输继续真实 settle 并保留
  费用与 sent/failed/unknown 回执。
- **恢复**：状态文件读取时旧 `sending`/`resolving` 一律归一为 `unknown`
  （不再变回 `scheduled`/`needs_time`）；旧无 `expiresAt` 记录只从可信
  `dueAt` 与 `expiresMinutes` 推导一次保守窗口，缺少时间/route/来源的歧义
  记录直接 `expired`，不从 `now` 续命。旧 `needs_time`/`resolving` 在
  `start()` 时本地过期，不重新调用模型解析时间。

## 晚安、睡眠周期与偏好

- **唯一调度**：`GoodnightCoordinator` 只注册为 `ScenarioScheduler` 的
  `goodnight` producer，没有新增 interval；C 的 `follow-up`/`idle-exit`/
  `group-participation` 注册保持不变。生产装配在 `src/index.js` 构造
  `GoodnightCoordinator` 后 `await goodnight.init()`，再在 scheduler
  `start()` 前 `register("goodnight", {tick})`。
- **睡眠周期**：`RhythmService` 仍每天只持久化一份原计划；`sleep_cycle_id`
  由 `personaId|timeZone|sleepAt` 的 SHA-256 派生（`sleep-<24hex>`），写入
  `rhythm_days.sleep_cycle_id`。读路径对迁移前旧行按已存 `plan_json` 补齐，
  重复 `ensureDay`、普通重启、跨午夜都以同一真实 `sleepAt` 为准；新的一天
  产生新周期。`current()` 同时返回 `sleepAt`/`sleepCycleId`。
- **候选与真实交流**：`#candidates` 只查已注册、启用、非 local 的
  `routes.kind='private'`；按 `store_history.conversation_key` 聚合最近
  `recentExchangeHours` 的真实记录，要求同一会话里先有 `role=user` 的
  `kind=event` 事件行（带 `source_event_id`），之后有 `role=assistant` 的
  `kind=delivery` 行（带真实 `unit_id`）。通知、欢迎、单独冒泡、
  `lastBotAt`、`delivery_units` 未 `sent` 都不算交流。
- **资格**：候选经 `platform_links`/`identities` 解析内部身份（只解析已存在
  link，不为晚安创建新身份）；`relationships.closeness ≥ minCloseness` 且
  `normalizeContactPreference(...) === "welcome"`。已有真实收尾
  （`chatExit.getTerminatedAt`）不主动晚安；space/avoid/pause/takeover/
  restore/名单/平台门仍由 Stage3Hub 与各原门决定，welcome 不放宽它们。
- **原子预占**：`#claim` 在单事务内按 `(persona_id, sleep_cycle_id)` 统计
  不同 `identity_id`，未达 `maxIdentitiesPerCycle` 才插入 `pending`
  （`UNIQUE(persona_id,sleep_cycle_id,identity_id)` 为最终跨平台/重启保护）；
  预占发生在任何生成/外发之前，`pending`/`sending`/`sent`/`unknown` 都占
  名额。只有显式 Identity merge 才使两个平台链同一个人；`unknown` 不跨
  账号补投。
- **执行窗口**：仅 `rhythm.current().state === "preparing_sleep"`、`now <
  sleepAt` 且剩余 ≤ `windowMinutes` 时执行；`expiresAt = min(sleepAt,
  now+window)`。真实 `sleep` 状态 `tick()` 返回 `sleeping`、零候选零发送；
  没有候选安静收尾，不强行把普通主动工作塞进夜晚。
- **发送链**：合成事件仍走 `readGate.access`、`captureSnapshot`/
  `snapshotIsCurrent` 与 `Stage3Hub.runWork({type:"goodnight"})`（父槽、
  actions 唯一键、原预算/资源门）。claim 在排队与 delivery 延迟期保持
  `pending`；真正 `adapter.send` 前的 `beforeSend` 重新读当前 config 并再
  核对 `enabled`、`preparing_sleep` 窗口/`sleepCycleId` 未变、route/身份/
  真实交流/偏好/收尾/名单/access/source 未变，任一项失败按原因落
  `suppressed`/`expired`，不发送。全部通过后才 CAS `pending → sending`
  并立即开始传输；CAS 之后只等 gateway 真实 settle，不再伪造取消。只有
  gateway `sent`/`partial` 且拿到 `unitId` 才 CAS `sent`，随后
  `activity.noteBot(routeKey, unitId)` + `store.append` 一条 assistant-only
  历史；`unknown` 保持 unknown、不写历史、不重发；传输已开始时不会被取消
  改写成 `cancelled`。
- **取消/恢复**：新的真实私聊输入、recall、debug、takeover 以及场景取消只
  取消队列/延迟期仍 `pending` 的晚安；已进入 `sending` 的在途传输等 gateway
  真实 settle，保留费用与 `sent`/`unknown` 回执，绝不把已开始传输伪造成
  `cancelled`。`init()` 把重启前的 `pending` 归一为 `expired`、
  `sending` 归一为 `unknown`，两者都不会重放旧候选。
- **偏好优先级**：`welcome` 只是晚安的额外必要条件，不放宽 space/avoid/
  pause/takeover/restore/名单/平台门；普通被动回复不受 `/晚安偏好` 影响，
  仍走原对话链。`neutral`/未知历史自由文本一律归一为 `neutral`，不推断
  `welcome`。

## 证据（本次实际运行）

- S6A `test/first-contact.test.js`：7 个用例（FINAL-FIXES 增 1 个 F3），真实
  SQLite/Store/Ingress/GovernanceHub/Identity/Source/List/ReadGate/Action/
  Stage3Hub/Activity/Relationship/persona loader + 真实 `deliverPreparedPlan`，
  假 adapter 不触网。覆盖：归一化与窄信任门、persona 模板、好友初见至多
  一次与重放/重启、自身入群与普通成员区分、等待期用户先说话与通知晚到、
  pause/来源失效/TTL/unknown、排队延迟期真实输入取消、已开始传输等待真实
  settle。
- S6B `test/group-participation.test.js`：13 个用例（FINAL-FIXES 增 2 个
  F5），真实 SQLite/Store/Source/List/Governance/ReadGate/Activity/
  Relationship/Action/Stage3Hub、真实 `IngressService`、
  `createReplyFlow().deliverPreparedPlan` 与可推进时钟；假 adapter 记录真实
  发送回执，`Engine.handle`/`budgetedChat` 一旦调用即失败。覆盖：默认关闭；
  未 @ 资格只认内部 synthetic（用户 `mentionedSelf` 伪造无效，子开关与
  collection route 正反）；兴趣 0 AI 且 sent 后才写 assistant-only/
  `noteBot`/delivery unit；同 actor 补充取消而乙无关不取消；跨 actor 仅在
  可核验引用 + 纠正词时取消；冒泡候选/下一 tick 发送/新群话取消；自身禁言
  与自身退群取消、普通成员不影响、解禁不重放；collection 未覆盖不生成；
  发送失败/unknown 不重发不写历史；自身禁言/整群禁言/离群三态持久与
  重启、整群解除不洗白自身禁言、对应解除或真实重新入群才恢复且不重放旧稿。
- 本次受影响小集：`runtime-policy` + `first-contact` + `message-batcher`
  共 57 项全绿（含 runtime-policy 中 collection/可信通知相关既有用例）。
  重跑只更新同一批断言，不把重叠数量累加为新总数。
- S6C `test/follow-up-window.test.js`：7 个用例，真实 `ChatExitState`/
  `Store`/`DeliveryRepository`（真实 `ensureRoute`/plan/begin/recordSent
  生成 `unitId`）、真实 `ScenarioScheduler`，假 `chat`/`deliver`/`readGate`/
  `activity`，固定注入时钟。覆盖：创建时安静时段一次性顺延；过期窗口
  `expired` 且 0 模型调用；旧 `needs_time` 本地过期、手写旧 `sending`
  重启归一为 `unknown` 且不再 due；`sent` 路径单条 assistant-only + 恰好
  一次 `noteBot`、模型调用时状态为 `sending`；`unknown` 不重发不记录；
  `cancelForSource` 按 provenance 取消；调度器立即 tick、失败隔离、
  stop 清 timer 且注册保留。
- S6C 受影响既有小集：`chat-exit` 13 项、`chat-activity` 2 项、
  `follow-up` 3 过/16 skip、`integration-wiring` 9 项、`server` 19 项、
  `group-participation` 11 项、`support-debug` 10 项、
  `gateway-interactions` 3 项，全部 0 fail。`follow-up` 的 16 个 skip 是
  已删除的时间解析/发送前 check AI 旧契约，不计入新覆盖。
- S6D `test/goodnight.test.js`：7 个用例（FINAL-FIXES 增 ⑥⑦），真实
  SQLite/Store/Identity/Source/List/Governance/ReadGate/Action/Stage3Hub/
  Activity/Relationship/Rhythm/persona loader、真实 `deliverPreparedPlan`
  与可推进假时钟，假 adapter 不触网。覆盖：①同一内部身份跨两个平台同一
  周期最多一条，第二 tick 不补发，unknown/restart 保 claim 不补投；②重复
  `ensureDay`、新建 `RhythmService` 与跨午夜周期稳定，新一天正常恢复；
  ③avoid、无真实交流、真实 sleep 均 0 候选 0 发送；④`preparing_sleep`
  尾部窗口内本地模板真实发送、assistant-only + 恰好一次 `noteBot`、
  0 模型调用，且普通 passive 在睡眠期仍被 `STAGE3_SLEEP` 拒绝（无夜间
  豁免）；⑤私聊 `/晚安偏好` 真实写入/读取 welcome/avoid、重复事件幂等、
  未知历史归一 neutral、群聊不生效；⑥`sent`/`unknown` 后显式 Identity
  merge 仍按真实 link 同周期去重、不重置全局名额；⑦排队延迟期取消只落
  `cancelled`，已开始传输等真实 settle 并保留 `sent`/`unit_id`。
  运行：`node --test test/goodnight.test.js`（在项目根目录）
  → 7 pass / 0 fail。
- S6D 受影响既有小集：`goodnight` + `first-contact` + `group-participation`
  + `follow-up-window` + `rhythm-relationships` + `sqlite-storage` +
  `stage3-assembly` + `stage3-boundary-fixes` + `integration-wiring` +
  `reply-flow` + `stage4-persona-quality` 共 94 项，93 pass / 1 fail。唯一
  失败是既有 `stage3-boundary-fixes` F4 的 self-danger 用例（期望
  `suppressed`，实际 `sent`）；把 D 对 `stage3.js` 的 3 处改动临时移除后该
  用例仍失败，确认不是 D 引入，D 未改动该闸门，也未在结果里把它算作已修。
  `sqlite-storage`/`stage4-persona-quality` 只更新了迁移 11 与
  `goodnightTemplates` 的快照断言。
- 改动文件 `node --check` 通过（index、goodnight、goodnight-preference、
  binding-commands、stage3、config、persona loader、relationships、rhythm、
  sqlite 与 011 迁移）；全阶段一次现有 `npm test`（726/700/10/16）和
  `npm run check`（退出0）已在 FINAL-FIXES 前由父任务执行；D 与
  FINAL-FIXES 都未重跑全量；`follow-up.test.js` 的 16 个旧 AI 契约用例仍
  显式 skip，不计入新覆盖。
- FINAL-FIXES 受影响子集：`node --test` 运行 `access-lists`、`budget`、
  `backup-restore`、`core`、`stage3-runtime-migrations`、`sqlite-storage`、
  `stage3-proactive`、`stage3-boundary-fixes`、`first-contact`、`goodnight`、
  `group-participation` 共 11 个文件 → 154 pass / 0 fail / 0 skip，退出0；
  `node --check` 通过 index/sqlite/group-participation/012 迁移。未重跑
  `npm test`/`npm run check`，所以这是相关子集而非全量回归；F1 的旧迁移
  断言已对齐 001–012，16 个旧回访 AI 契约 skip 保持不变。

## 未验证（明确声明）

- **没有真实 QQ/NapCat 环境验证**：notice 字段、自身入群/禁言/离群语义、
  群消息归一化与真实发送回执均来自离线契约测试与假 adapter。
- **没有真实付费 AI、真实部署、真实群/账号验证**；A1 与群参与模板路径
  设计上不调用模型，未发生付费生成。
- 群欢迎的名单门用事实 `senderId`（即 bot 自己）做 `governance.canDeliver`
  判定；若启用 `policy.allowedGroups` 且未放行该群，群欢迎会被保守抑制。
  这是有意保守，未伪造发送者绕过。
- 群参与的数量限制（窗口样本、每日上限、冷却、安静阈值）只在可推进假时钟
  的离线用例中验证，未在真实群规模/消息速率下长期运行；`purposes` 没有 Web
  表单，`unknown` 启发式未做人工标注校准。
- 群参与兴趣匹配只是人格公开偏好/观点的本地词面重合，不是语义模型；信息
  不足时静默，宁可少说。
- **C 的固定窗口与恢复只在假时钟/手工旧状态文件上验证**：没有真实进程崩溃、
  真实 gateway 超时或真实 OneBot 断线重连样本；`unknown` 恢复逻辑未在真实
  发送中触发过。
- **C 没有真实 AI 调用证据**：新路径刻意不调用时间解析/发送前 check 模型，
  正常内容生成只由假 `chat` 验证一次预算调用；真实模型延迟/失败未实测。
- C 的取消路径（新输入、recall、debug、takeover）由既有套件与静态接通覆盖，
  未做真实平台事件并发矩阵。
- **D 的晚安发送只在假 adapter 上验证**：没有真实 QQ/NapCat 发送回执、
  真实 OneBot 断线重连、真实进程崩溃或真实 gateway 超时样本；`unknown`
  保持 claim 的行为由假适配器失败与手工恢复状态验证，未在真实发送中触发。
- D 的「真实交流」依赖既有 `store_history` 的 user event 行与 assistant
  `delivery` 行引用；没有对真实账号的历史数据回填验证，也没有真实关系
  closeness 分布样本。跨平台「同一内部身份」只在显式 Identity merge 的
  离线夹具上验证，未接真实双平台账号。
- `/晚安偏好` 的写入口只在归一化私聊事件与真实 `RelationshipService` 上
  验证；没有真实 QQ 命令日志、没有 Web 表单，也没有与旧自由文本
  `contact_preference` 的生产数据迁移样本（旧值按 neutral 读取）。
- D 没有真实付费 AI 调用：模板路径 0 模型；`Stage3Hub` 的预算/资源门沿用
  真实实现但未在真实付费环境下跑一次晚安。
- **FINAL-FIXES 的 F3 取消/首发复核只在假队列与假时钟上验证**：没有真实
  gateway 排队、真实延迟或真实 OneBot 发送中取消样本；“已开始传输不可
  伪造 cancelled”由受控假 adapter 验证。
- **F4 的 merge 去重只在离线 SQLite/Identity 夹具上验证**：没有真实双平台
  账号 merge、真实 split 后 claim 行为或真实历史数据样本；
  `platform_links` 当前身份匹配逻辑未在真实合并事件中触发。
- **F5 的群生命周期持久只在同进程新建 coordinator 上验证**：没有真实进程
  崩溃/重启、没有真实 NapCat 禁言通知变体；“整群解除/自身解除”的区分依赖
  归一化事实 `metadata.wholeGroup`/`targetId="all"`/`selfAffected`，真实
  平台字段组合未实测。
- FINAL-FIXES 没有重跑全量 `npm test`/`npm run check`，也没有真实 QQ/
  付费 AI/部署；阶段末仍以父任务已有基线加本批受影响子集为证据。

## 后续批次依赖

- B 已复用 A 的 `selfNoticeSubject` 与 `group_ban`/`group_decrease`
  `selfAffected` 元数据；B 不修改初见内部生命周期表，只在自身禁言/离群时
  取消本场景 pending。
- C 已完成统一调度迁移：`group.tick()`、回访 tick、idle tick 都注册到
  `ScenarioScheduler`，生产环境不再由 `FollowUpScheduler` 自建 interval。
  shutdown 顺序保持 `group.close()` → `stage3.close()` → `firstContact.drain()`
  → `group.drain()`，`scenarioScheduler.stop()` 在 `followUp.stop()` 之前。
- C 暴露给后续的接口：`scenarioScheduler.register(id,{tick,stop})`（D 的
  晚安/周期 producer 在 `start()` 前注册）、`followUp.inspect(routeId)`、
  `followUp.cancelForRoute/cancelForSource/cancelAll`、
  `chatExit.cancelForRoute/cancelForSource/cancelAll`、状态条目的
  `provenance`/`routeId`/`expiresAt`。D 不应新建第二个 timer，也不应复制
  正文或另造关系/资源权威。
- D 已接上 C 的 producer 注册：`goodnight` 与 `follow-up`/`idle-exit`/
  `group-participation` 共用 `ScenarioScheduler`；睡眠周期复用
  `rhythm_days` 原计划，偏好复用 `relationships.contact_preference`，预占
  使用迁移 011 的 `goodnight_claims`，群生命周期派生状态使用迁移 012 的
  `group_participation_state`，没有第二 timer/正文/关系/预算权威。
  C 的 `followUp.inspect/cancel*`、`chatExit.cancel*` 仍是回访取消接口，D
  只按真实输入/recall/debug/takeover 取消自己的 `pending` claim。
- D 未做的新增范围（按冻结 Brief）：真实平台/付费 AI/部署/额外矩阵/
  第二 review 不做；夜间敞口仍由原 space/avoid/pause/takeover/restore 门
  决定，welcome 不放宽。
- 任何新主动场景必须复用 Hub 父槽、actions 唯一键、source/access/版本门与
  gateway 的 `sent` 单元引用；不得新增平行正文/预算/资源权威。
- 阶段 7–8、当时的许可恢复、push 均不在本批范围。
