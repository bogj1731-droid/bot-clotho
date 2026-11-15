# 阶段 4A–4C：人格数据包与成本档

> 本文是阶段4A–4C当批记录，保留当时的设计、验证与限制；4D 随后已实现，后续阶段也改变了部分边界。当前框架名为 bot-clotho（内部默认人格仍为 Alice），现行使用与维护见 [README](../README.md) 与 [维护指南](MAINTENANCE.md)。文中提到的开发时内部日志/自测记录未随仓库提供。

状态：4A（读取边界与 AccessContext）、4B（Stage3Hub 动作计划）、4C（人格包/快照、`chat.qualityMode`、独立审校、成本档记忆判断）已实现并有定向测试；**未跑全量 `npm test`**，未连接真实 OneBot/QQ/模型，未做实平台演练。4D 的持久增量记忆、处理水位、纠正版本、身份合并和 SQLite 迁移当时未在本阶段实现。

## 人格包

- 配置：`persona.package` 是相对于 `personas/` 的 `.json` 路径，例如 `"fallback/alice.json"`；空字符串表示不启用包。路径必须是相对路径、以 `.json` 结尾，不能包含绝对路径、反斜杠、`.`/`..` 段，最长 240 字符。
- 包只能是纯数据 JSON，允许字段仅 `name`、`systemPrompt`、`preferences`、`opinions`。`systemPrompt` 最长 20000 字，`name` 1..80 字，两个列表各最多 8 条、每条 1..120 字。包不能包含工具、权限、名单、预算、投递或 schema 配置；出现未知字段按坏包处理。
- 包文件上限 256 KiB，必须是 `personas/` 下真实存在的普通文件；符号链接解析后逃出 `personas/` 也会被拒绝。
- 叠加顺序：未选包时为内置人格（旧 `ai.systemPrompt`、`persona.name`、`persona.preferences`、`persona.opinions`），再叠加 `persona.overrides`；选包后以包为 base，再叠加 `persona.overrides`，**不再把旧 `ai.systemPrompt`/`persona.preferences`/`persona.opinions` 合并进包**。这是有意的切换语义：显式选包表示切换设定来源，不靠猜测“旧值等于默认值所以用户没改过”来覆盖新包。
- `persona.overrides` 只允许同样的四个字段，并受同样的长度/条数校验；非法覆盖会被忽略并告警，不影响包或内置人格。
- 包缺失、JSON 损坏、字段非法、越界或过大时，Agent 仍可用内置 Alice 人格聊天；每轮会记录一条只含包路径和失败原因的告警，不记录包正文。配置校验只校验路径/字段格式，不要求文件在保存时存在，因此部署顺序不会把配置写坏。
- 每个真实回合开始时只加载一次人格快照，本轮生成、工具环、审校和短期状态更新都使用同一份冻结数据；`data/config.json` 的修改在下一轮生效，不改变本轮回执和历史。稳定人格仍在 system 稳定前缀，动态记忆、画像和表情状态仍只在本轮 user 动态上下文里。

示例：

```json
{
  "name": "Alice",
  "systemPrompt": "你是 Alice……",
  "preferences": ["喜欢安静地听人说话", "喜欢热牛奶"],
  "opinions": ["觉得真诚比漂亮话重要", "认为休息不是浪费时间"]
}
```

```json
{
  "persona": {
    "package": "fallback/alice.json",
    "overrides": { "name": "Alice", "preferences": ["喜欢热牛奶"] }
  }
}
```

想回到旧人格：把 `persona.package` 设为空，旧 `ai.systemPrompt`/`persona` 字段立即重新作为 base；想只微调包：使用 `persona.overrides`，不要修改包或期待旧字段被合并。

## 成本档与审校

- `chat.qualityMode` 可为 `cost`（默认）或 `review`。
- `cost`：普通无工具文字回合只调用一次聊天模型；不调用独立审校，送达提交后也不另起记忆判断模型。本地格式、安全、长度校验和既有 ConversationState 的初始化、注入、衰减、权限门仍在；但依赖审校返回的话题/事项/偏好/用户情绪增量在该档不会每轮更新。
- `review`：在既有 `conversationState.enabled`/`reviewEnabled`、AI Key、非空草稿、该轮未执行工具等条件满足时调用一次审校；审校仍只发送 `current_user`、`draft_reply` 和数字/布尔 `style_flags`，严格校验完整 JSON，失败/超时/非法枚举时使用原草稿，不循环重生成。工具、联网、外发回合仍跳过审校。
- 旧配置没有 `chat.qualityMode` 时按 `cost` 处理。升级后，即使旧 `conversationState.reviewEnabled` 仍是 `true`，也不会在 `cost` 档偷偷发起审校；需要旧行为必须在配置中显式写 `"chat": { "qualityMode": "review" }`。
- 审校逻辑已抽到 `src/chat/review.js`，`Engine._reviewReply` 只是兼容包装；`src/chat/generate.js` 的生成循环未回写审校。

## 记忆判断

- `memory.enabled`/`autoExtract` 仍控制记忆注入和自动抽取。`cost` 档普通已送达回合不再启动记忆判断模型（本轮模型总数仍为 1），也不把无法验证的模型建议落库。
- 显式“请记住……”不依赖审校或记忆判断模型，仍由本地规则直接保存；`forget` 仍直接跳过。带真实来源/受众的既有显式记忆路径保留。
- 日/周用户理解整理是独立后台任务，不属于普通回合判断；本阶段没有关闭它。
- 4D 才做长期增量抽取、处理水位持久化、纠正版本、合并与迁移；本阶段没有用未完成水位冒充已实现。

## 兼容示例

旧配置（未写 `chat` 和 `persona.package`）继续可聊，人格来自旧 `ai.systemPrompt`/`persona`，行为变化仅是默认不再审校/自动记忆判断：

```json
{
  "ai": { "systemPrompt": "你是 Alice……" },
  "conversationState": { "enabled": true, "reviewEnabled": true }
}
```

恢复旧审校行为：

```json
{
  "chat": { "qualityMode": "review" },
  "conversationState": { "enabled": true, "reviewEnabled": true }
}
```

## 本批边界与 4D 切缝

- 本批只做 4A–4C 的接线和必要旧测试时钟修正；没有新增供应商、UI、依赖、后台 agent 或真实平台演练，没有改鉴权/监听/投递硬门。
- 人格包不能修改 Store schema、工具实现、权限/名单/预算或发送规则；这些仍由代码和配置校验硬门控制。
- 4D 计划：持久增量记忆与画像水位、纠正版本、跨通道身份合并、SQLite 迁移、host 统一超时/取消/usage；这些在本阶段均未实现。
