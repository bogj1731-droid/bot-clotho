# 阶段 6：可信初见与首轮合并（A1/A5）

## 当前状态

- **A1（可信初见入口与至多一次欢迎）已完成**：真实 `friend_add` 与 bot 自身
  `group_increase` 通知经 OneBot 归一化、窄信任采集、持久生命周期与
  Stage3Hub/actions 候选，最终以本地人格模板生成 `ExpressionPlan` 并走既有
  gateway 投递；真实 sent 单元写 assistant-only 引用与 `activity.noteBot`。
- **A5（真实接线）本批覆盖**：normalized notice → Hub 场景 → actions →
  gateway → 既有 delivery unit/attempt，未新增平行正文/预算/资源权威。
- **B（群统计/兴趣接话/冒泡）、C（统一回访/收尾）、D（周期/晚安）尚未开始**。
  本批没有旧 follow-up timer 可退出，也没有宣称移除任何旧 tick；旧 tick
  按阶段计划留给后续批次逐场景处理。
- 主动初见**默认关闭**。关闭时被动 @、普通消息、好友申请处理保持原行为。
- 本批证据：基础124项（含新文件6项）、相关50项、迁移31项通过；20个改动JS路径语法检查通过。重跑不重复计数，其他旧文件新增用例未汇总为“总新增”。未运行阶段末全量或真实平台验证。
- 操作偏差：两次Python heredoc修改迁移注册与新增测试，违反既定read/edit纪律；自测记录明确无权限拒绝。偏差已披露，代码不因写法重写，也不据此扩大后续权限；后续实例继续read/edit。许可调整仍暂停，不push。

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

## 证据（本次实际运行）

- `test/first-contact.test.js`：6 个用例，真实 SQLite/Store/Ingress/
  GovernanceHub/Identity/Source/List/ReadGate/Action/Stage3Hub/Activity/
  Relationship/persona loader + 真实 `deliverPreparedPlan`，假 adapter 不触网。
  覆盖：归一化与窄信任门、persona 模板、好友初见至多一次与重放/重启、
  自身入群与普通成员区分、等待期用户先说话与通知晚到、pause/来源失效/TTL/
  unknown。
- 受影响小集：`onebot-normalize`（15）、`runtime-policy`（31）、`core`（72）
  全绿；`stage4-persona-quality`/`stage3-assembly`/`stage3-proactive`/
  `stage3-runtime-actions`/`stage3-boundary-fixes`（50）全绿；
  `stage3-runtime-migrations`/`sqlite-storage`/`access-lists`/`budget`（31）全绿。
- 所有改动文件 `node --check` 通过；`npm test`/`npm run check` 全量由父任务
  在阶段末执行，本任务未跑。

## 未验证（明确声明）

- **没有真实 QQ/NapCat 环境验证**：notice 字段、自身入群 `sub_type`、禁言/离群
  语义、真实发送回执均来自离线契约测试与假 adapter。
- **没有真实付费 AI、真实部署、真实群/账号验证**；A1 设计上不调用模型。
- 群欢迎的名单门用事实 `senderId`（即 bot 自己）做 `governance.canDeliver`
  判定；若启用 `policy.allowedGroups` 且未放行该群，群欢迎会被保守抑制。
  这是有意保守，未伪造发送者绕过。

## 后续批次依赖

- B 可复用：`firstContact.cancelForSelfNotice`、`group_ban`/`group_decrease` 最小
  notice 事实与 `selfAffected` 元数据、持久通知来源键规则。
- 任何新主动场景必须复用 Hub 父槽、actions 唯一键、source/access/版本门与
  gateway 的 `sent` 单元引用；不得新增平行正文/预算权威。
- 阶段 7–8、许可恢复、push 均不在本批范围。
