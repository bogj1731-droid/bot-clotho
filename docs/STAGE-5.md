# 阶段5：表达、轻互动与真实送达（S5A/A1 完成范围）

## 当前状态（2026-11-13）

S5A 已完成 A1（有序表达单元与保护性本地格式化）及 A5 随批的“真实消费者消费 + 最小资源归一/拒绝”部分。真实 `Engine` 的主回复成功分支已经消费新模块：模型输出若是普通文本，就按单 text 计划本地格式化；若带可选 `[[alice-units]]` 信封，则按同一次生成给出的有序 text/face/image 单元生成可信计划。旧 `reply.text/faces/images` 保持兼容，`reply.expressionPlan` 是新接口。表情 claim 现在返回可信 `resource` 引用；裸 `send_image` URL 因没有既有可信解析边界而明确拒绝，不再进入旧发送器。

本批**没有**完成 5B：`createReplyFlow`、`delivery.js`、`storage/delivery.js` 的逐单元发送、取消、partial history 和 typing 迁移都未改动；旧发送器仍只把 `plan.legacy` 当两段纯文本兼容，不能声称多单元实际投递已完成。chatExit 终止表情、`_stage3LocalSupport` 兜底、AI 错误/Never 分支不生成计划，边界见下文。A2–A4（gateway/撤回/轻互动）未开始。真实 QQ/NapCat、付费 AI、服务启动与部署均未验证。

本批真实执行的是定向小测试，不是阶段末全量：`npm test` / `npm run check` 未运行；这些数字不能替代 §7 的阶段末验收，也不能跨批相加。

## 本批落点

| 文件 | 职责 |
| --- | --- |
| `src/chat/format-text.js`（新） | 本地保护区识别与保守横向空白清理；无 AI、无 Markdown 框架 |
| `src/gateway/expression-plan.js`（新） | 解析可选表达信封、可信 plan/unit 分配、maxUnits 无损合并、媒体资源校验、legacy 投影 |
| `src/engine.js` | 主回复 final 与非 final 成功分支消费计划；system 提示按 `gateway.maxUnits` 注入可选协议；非法计划明确抑制 |
| `src/chat/tools.js` | `send_image` 不再广告/不把裸 URL 写入 images；`send_sticker` 同时登记 `state.media` |
| `src/stickers.js` | `claim()` 成功结果新增 `resource` 可信引用（不新增事实库） |
| `src/config.js` | `gateway.maxUnits` 默认 4，整数 1–8 校验 |
| `src/hub/debug-session.js` | 调试覆盖白名单加入 `gateway.maxUnits` |
| `test/stage5-expression.test.js`（新） | 11 项定向测试：格式化/信封/越权/合并/媒体/Engine/配置/调试 |
| `test/core.test.js`、`test/stage4-generate.test.js` | 受影响断言随 A5 资源边界更新 |

## 接口

### `src/chat/format-text.js`

- `detectProtectedRanges(text)` → `{start,end,type}[]`，类型含 `fenced_code`、`inline_code`、`url`、`email`、`windows_path`、`unc_path`、`posix_path`、`formula`、`quoted_text`、`table`、`structured_json`。
- `formatText(text)` → `{text,ranges,changed}`；`ranges` 按输出文本重新计算。只删除 CJK↔CJK、CJK↔ASCII 字母/数字边界上的空格/制表符；英文词间、数字与单位间、换行、行首尾一律保留；无法判断时保留原样。
- `PROTECTED_TYPES`：保护类型清单。

### `src/gateway/expression-plan.js`

- 常量：`EXPRESSION_PLAN_VERSION=1`、`DEFAULT_MAX_UNITS=4`、`MIN_MAX_UNITS=1`、`MAX_MAX_UNITS=8`、`DEFAULT_PLAN_TTL_MS=300000`、`EXPRESSION_ENVELOPE_PREFIX="[[alice-units]]"`、`UNIT_KINDS=["text","face","image"]`。
- `class ExpressionPlanError extends Error { code }`；代码含 `INVALID_ENVELOPE`、`MAX_UNITS_EXCEEDED`、`UNTRUSTED_MEDIA`、`INVALID_MAX_UNITS`、`INVALID_TTL`、`INVALID_FACE`、`INVALID_TEXT`。
- `maxUnitsFor(config)`：读 `config.gateway.maxUnits`，非法回落 4。
- `parseExpressionEnvelope(text)`：仅当 trim 后以 `[[alice-units]]` 开头才解析；可跟 ```json fence。返回 `{status:"plain",text}`、`{status:"units",units}` 或 `{status:"invalid",reason,detail}`。unit 只允许 `type` + `text`/`faceId`；出现路由、路径、URL、planId/unitId、状态等额外字段即 `UNTRUSTED_FIELDS`（整轮非法，不做局部降级）。
- `buildExpressionPlan({text,faces,images,media,conversationKey,route,access,sourceSnapshot,sourceEventIds,maxUnits,now,ttlMs,inputVersion})`：返回深冻结计划。routeId/bot/audience/access/source/versions/createdAt/expiresAt/planId/unitId 全部由宿主可信上下文生成；模型不能覆盖。`planId` 形如 `plan_<uuid hex>`，`unitId` 为 planId+ordinal+kind 的 sha256 前缀（同 plan 内稳定），并带 `refs` 指向 plan/route/bot/source keys/event ids/inputVersion/accessVersion/expiresAt。
- 单元顺序：信封单元 → 工具加入的 faces → 已登记 media/legacy images。`maxUnits` 超限时先无损合并相邻 text（只在空白/全角/CJK 边界做直接拼接）；仍超则抛 `MAX_UNITS_EXCEEDED`，不静默截断重要末段。
- 媒体：只接受 `data:image/...;base64,`；带 `resource` 的表情资源必须是 `visibility:"public"`，或 `visibility:"route"` 且 `resource.routeId === access.routeId`；其他情况抛 `UNTRUSTED_MEDIA`。无 `resource` 的旧 data URL 以 `inline_compat` 兼容并记 `inline_image_without_resource`；任何 http(s) 图片 URL 直接抛 `UNTRUSTED_MEDIA`。
- `planLegacyReply(plan)` → `{text,faces,images}`，供旧发送器只读兼容。

计划顶层：`version/planId/routeId/botAccountId/conversationKey/route/audience/access/source/versions/createdAt/expiresAt/maxUnits/units/legacy/warnings`。`legacy.text` 在多个 text 单元间用换行连接（旧发送器仍最多两段）；`legacy.faces/images` 按单元顺序投影。

### Engine 消费

- `_runAI` 的系统提示按 `maxUnitsFor(config)` 在 >1 时注入一行可选协议：默认纯文本；只有确实需要 2–N 个有序语义单元时才用 `[[alice-units]]`；只允许 text/face；不得写路由/路径/URL/planId/unitId/状态/回执。
- final 分支和“工具耗尽”非 final 分支在审校/动作结果之后调用 `_expressionPlanFor`；成功时回复字段 `text/faces/images` 取 `plan.legacy`，并新增 `expressionPlan`；`turn.assistantText` 使用最终格式化文本。计划生成失败返回 `{text:"",faces:[],images:[],suppressed:true,reason:"expression_plan_invalid"}`，不把结构 JSON 或未验证媒体交给发送器。
- chatExit 终止表情、本地 local_support 兜底、AI 错误分支仍是旧形态，不带 `expressionPlan`；这些路径的迁移留给后续批次并如实记录。

### 配置与调试

- `gateway.maxUnits`：默认 4，校验为 1–8 的整数；配置缺失/非法时读取路径回落默认，但 `validateConfig` 会拒绝非法写入。
- 调试覆盖白名单新增 `gateway.maxUnits`（整数 1–8），走既有 `effectiveConfig` 路径。

## 测试与证据

本批命令均在 `/home/kerze/bot/qqbot_kerzeftu/.harness/stage5-implementation/S5A` 下、`TMPDIR=<own tmp>` 执行；详细命令/退出码/失败修复见同目录 `self-test.md`。

- `node --test test/stage5-expression.test.js`：11/11 通过，首次 2 项失败后修正测试断言/夹具，再通过。
- `node --test test/core.test.js`：72/72 通过（含更新后的 3 项 send_image/sticker 用例与 1 项格式化期望）。
- `node --test test/stage4-generate.test.js`：10/10 通过。
- `node --test test/chat-exit.test.js`：13/13 通过。
- `node --test test/stickers.test.js test/support-debug.test.js test/core-contracts.test.js`：47/47 通过。
- `node --test test/runtime-policy.test.js test/integration-wiring.test.js`：36/36 通过。
- 7 个改动源码文件的 `node --check` 均退出 0。

这些使用真实 Engine/Store/Hub/工具运行时与假 chat/sticker 服务，不是供应商或 QQ/NapCat 端到端验证。

## 未验证与已知边界

1. 旧 `createReplyFlow`/`delivery.js` 仍最多两段纯文本，逐单元 sent/failed/unknown、取消剩余单元、HTTP finish 与 partial history 的 gateway 迁移属于 5B；不能把 `expressionPlan` 的存在说成已完成多单元投递。
2. `storage/delivery.js` 的 `createPlan` 目前仍要求每个 unit 的 `payload.text` 为字符串；把非 text 单元写账本需要 5B 扩展，本批未改。
3. `review` 质量档若替换草稿，替换文本仍会作为该轮最终 `text` 进入计划；多单元信封在审校替换时可能丢失，仅在 cost/默认链验证。
4. 信封前缀是保留哨兵；普通文本若恰好以 `[[alice-units]]` 开头会被当作信封解析，非法则明确抑制。
5. 真实平台 capability、撤回/拍一拍/reaction、自消息匹配与人工接管均未实现/未验证（A3/A4）。
6. 不支持音视频/任意 URL 下载器/新媒体生成 provider；`send_image` 只做明确拒绝，未接入可信远程资源登记。
