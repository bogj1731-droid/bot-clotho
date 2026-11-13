# 阶段 6：可信初见与群参与（A1–A3/A5）

## 当前状态

- **A1（可信初见与至多一次欢迎）已完成**：真实 `friend_add` 与 bot 自身
  `group_increase` 通知经 OneBot 归一化、窄信任采集、持久生命周期与
  Stage3Hub/actions 候选，最终以本地人格模板生成 `ExpressionPlan` 并走既有
  gateway 投递；真实 sent 单元写 assistant-only 引用与 `activity.noteBot`。
- **A2/A3（合法群观察、兴趣接话与安静冒泡）已完成**：只有已获 `collection`
  授权并已成功登记来源的群消息才进入本地有界统计；默认**全部关闭**。
  兴趣接话与冒泡只使用内部 synthetic 场景事件构造未 @ 资格，不能靠用户
  载荷伪造 `mentionedSelf`，`collection` 本身也不授予互动资格。
- **A5（真实接线）本批覆盖**：normalized notice → Hub 场景 → actions →
  gateway → 既有 delivery unit/attempt，未新增平行正文/预算/资源权威。
- **C（统一回访/收尾）、D（周期/晚安）尚未开始**。本批新增群 producer 提供
  显式 `tick`/`close`/`drain` 接口，仍由既有 `FollowUpScheduler.onTick`
  统一驱动，没有第二个永久 interval，也没有宣称移除任何旧 tick。
- 主动初见、兴趣接话与冒泡**默认关闭**。关闭时被动 @、普通消息、好友申请
  处理保持原行为。
- 本批证据：新增 `test/group-participation.test.js` 11 项；受影响既有小集
  `runtime-policy`/`first-contact`/`message-batcher` 57 项全绿；改动文件
  `node --check` 通过。未运行阶段末全量或真实平台验证。
- 操作偏差：本批两次用 shell `grep` 读取源码（查 `replyToKey`、查既有测试
  名单），违反既定 read/edit 纪律；无权限拒绝，已停止该做法并在
  `self-test.md` 披露。许可调整仍暂停，不 push。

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
  不无限推迟。自身禁言/离群/群关闭取消 pending；普通成员禁言/退群不影响
  本 route；解禁/新自身入群只清状态，不重放旧稿。
- 无回应只降低后续主动意愿/维持冷却，不追问、不补投；没有真实回执不宣称
  成功。旧回访 timer、autonomy/QZone 周期未被本批改动。

## 证据（本次实际运行）

- S6A `test/first-contact.test.js`：6 个用例，真实 SQLite/Store/Ingress/
  GovernanceHub/Identity/Source/List/ReadGate/Action/Stage3Hub/Activity/
  Relationship/persona loader + 真实 `deliverPreparedPlan`，假 adapter 不触网。
  覆盖：归一化与窄信任门、persona 模板、好友初见至多一次与重放/重启、
  自身入群与普通成员区分、等待期用户先说话与通知晚到、pause/来源失效/TTL/
  unknown。
- S6B `test/group-participation.test.js`：11 个用例，真实 SQLite/Store/
  Source/List/Governance/ReadGate/Activity/Relationship/Action/Stage3Hub、
  真实 `IngressService`、`createReplyFlow().deliverPreparedPlan` 与可推进时钟；
  假 adapter 记录真实发送回执，`Engine.handle`/`budgetedChat` 一旦调用即失败。
  覆盖：默认关闭；未 @ 资格只认内部 synthetic（用户 `mentionedSelf` 伪造无效，
  子开关与 collection route 正反）；兴趣 0 AI 且 sent 后才写 assistant-only/
  `noteBot`/delivery unit；同 actor 补充取消而乙无关不取消；跨 actor 仅在
  可核验引用 + 纠正词时取消；冒泡候选/下一 tick 发送/新群话取消；自身禁言
  与自身退群取消、普通成员不影响、解禁不重放；collection 未覆盖不生成；
  发送失败/unknown 不重发不写历史。
- 本次受影响小集：`runtime-policy` + `first-contact` + `message-batcher`
  共 57 项全绿（含 runtime-policy 中 collection/可信通知相关既有用例）。
  重跑只更新同一批断言，不把重叠数量累加为新总数。
- 改动文件 `node --check` 通过；`npm test`/`npm run check` 全量由父任务在
  阶段末执行，本任务未跑。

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

## 后续批次依赖

- B 已复用 A 的 `selfNoticeSubject` 与 `group_ban`/`group_decrease`
  `selfAffected` 元数据；B 不修改初见内部生命周期表，只在自身禁言/离群时
  取消本场景 pending。
- C 接群 producer 的显式接口：`group.tick()` 由既有
  `FollowUpScheduler.onTick` 统一调用；shutdown 顺序为 `group.close()` →
  `stage3.close()` → `firstContact.drain()` → `group.drain()`。C 统一回访/
  收尾时不要新建第二 interval，也不要绕过既有 actions/预算/gateway。
- D 的睡眠周期/晚安仍待做；本批只复用 `rhythm` 的现有作息门，没有新增
  `sleepCycleId`、偏好三态或跨平台预占。
- 任何新主动场景必须复用 Hub 父槽、actions 唯一键、source/access/版本门与
  gateway 的 `sent` 单元引用；不得新增平行正文/预算/资源权威。
- 阶段 7–8、许可恢复、push 均不在本批范围。
