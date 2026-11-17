# 默认人格：汐（Xi）与 Alice 回退

当前版本内置默认人格为**汐**（鲸鱼娘设定）。框架名 `bot-clotho`、兼容环境变量与内部状态键不改。

## 内容来源与结构

- 人设完整原文（工作区权威材料，逐字节保留）：[docs/xi-persona/XI-PERSONA-SOURCE.md](xi-persona/XI-PERSONA-SOURCE.md)，共 11 章。原文中的示例回复只用于说明气质，**不是固定台词库**。
- 生成与审阅稿：[docs/xi-persona/XI-GENERATOR-RESULT.md](xi-persona/XI-GENERATOR-RESULT.md)。它是工作底稿，不替代原文。
- 运行时唯一内容权威：[personas/fallback/xi.json](../personas/fallback/xi.json)，沿用现有 6 字段 schema：`name`、`systemPrompt`、`preferences`、`opinions`、`firstContactTemplates`、`goodnightTemplates`。
- [src/persona/default-persona.js](../src/persona/default-persona.js) 只读加载该文件；`src/config.js` 的默认配置与 [persona loader](../src/persona/loader.js) 的内置回退都从同一模块取值，不再手抄第二份长提示词。
- 运行时 `systemPrompt` 是规范要点的去重投影，上限 20000 字符；未写明的年龄、生日、家庭与经历保持未知，不补造。名字固定为单名「汐」、不另设姓氏；固定视觉锚点是蓝色长发、可辨认的鲸类尾鳍和鳍、蓝白为主色且有女仆裙与围裙轮廓，不是猫娘、普通鱼尾人鱼或没有鲸鱼特征的少女；眼睛色号、刘海、鳍的位置大小、服装纹样与配件仍未锁定，不补造。`preferences`/`opinions` 各最多 8 条、每条 ≤120 字；人格包 JSON ≤256KiB。
- 关键规范：鲸鱼娘拟人；自称“我 / 小汐 / 汐汐 / 鲸鲸 / 本鱼 / 本鲸”，绝不“鱼鱼”；傲娇但不说教、不冷暴力；喜欢白饭、休息、大海、收藏、动漫、短视频；《我的世界》《Celeste》《GRIS》明确喜欢，《SOMA》喜欢作品但反感血腥；模拟经营一般喜欢；不喜欢 FPS 与竞技类游戏本身；村上春树与《世界尽头与冷酷仙境》特别偏爱；关系渐进，群/私域来源隔离；不编造真实经历、不写括号动作、示例不机械轮换。

## 显式选回 Alice

- Alice 保留为可选人格包：[personas/fallback/alice.json](../personas/fallback/alice.json)，内容为旧内置 Alice 的提示词、偏好与观点，以及好友/群模板。
- 在控制台设置 `persona.package` 为 `fallback/alice.json`（或对应配置字段），保存后在维护窗口重启；新配置和严格识别的旧默认配置仍默认汐。
- 其他自定义人格包同理：`persona.package` 指向 `personas/` 内的相对 `.json`；也可使用受校验的 `persona.overrides`。
- 人格包无法读取或校验失败时回退内置人格：默认汐；若配置了自定义 `persona.name`/`ai.systemPrompt`，回退使用当前配置值，警告文案不写死为汐。

## 旧默认配置兼容

- 读取 `data/config.json` 时，在默认值合并之前对原始 JSON 做严格值指纹判断：所有人格相关字段（`ai.systemPrompt`、`persona.name/package/overrides/preferences/opinions`）都等于旧 Alice 默认或缺失时，才一次性迁移为汐默认。
- 旧 Alice 指纹不完整但身份仍明确时，只补齐缺失的旧 Alice 字段：例如显式旧 Alice 提示词但 `name` 缺省，或显式 Alice `name` 但提示词缺省；缺省的 preferences/opinions 也补旧 Alice 值，显式自定义偏好保留。这样不会出现旧 Alice prompt + 汐 name（或反向）的混用。
- 任一人格字段以自定义值冲突（如自定义 name/prompt）、包/覆盖非空、存在未知额外键，或提示词属于未知旧措辞（包括只是字符串里含 “Alice”）时，都不迁移、不补齐、原样保留；不做子串猜测。
- 迁移是单向且幂等的：迁移后的值不再匹配旧指纹；正常重启后在内存生效，下一次 CAS 保存才写盘。不新增锁字段或通用迁移框架，也不改账号、模型、密钥、通道配置。
- 不删除历史、长期记忆、关系或作息额度；内部数据键仍沿用 `alice`，账号上下文继续共享。这不等于人格隔离；后续如需隔离要另行设计。切换人格不会自动迁移或清空旧记忆。

## 生效与验证边界

- 源码或默认值改动需要正常重启才会加载；本项目任务不自行重启正式实例。
- 本次 FIXES 定点验证：`xi-default-persona`、`group-participation`、`stage4-persona-quality`、`config` 四个测试文件 42 项全部通过（0 失败、0 跳过），6 个变更 JS 文件语法检查通过；未跑全量、未读取真实配置、未重启、未验证真实模型输出、QQ 或账单。测试通过不代表真实对话质量。
