# 任务式控制台：最小接口契约（v1）

状态：**v1 字段已接线（T01 后端 / T02 前端 / T03 测试与文档）**。以下四个新增只读 GET 已进入 `src/console/view.js` 与 `src/server.js`；定向合成测试覆盖授权、分页、墓碑/删除、恢复门与拒绝先正文。合并后后端定向测试 8/8 通过；逐页 A 迁移后前端定向 14/14 通过，隔离浏览器覆盖四条连续流程与 19 个场景。仍未全量回归、未启动正式实例、未接真实平台；目录分页先汇集目录元数据后在内存筛选，游标随进程重启失效，未做大数据集性能验收。配套[任务架构](CONSOLE-TASK-ARCHITECTURE.md)。早期连续原型中的账号、人物、记录、版本、故障与配置字段均为合成内容，不是当前服务端响应规范。

## 1. 设计边界

入口为「运行 / 会话与对象 / 机器人 / 维护」，不是把旧九页折叠进四个菜单。活动查询、配置草稿和对象上下文跨入口复用。canonical identity 只用于定位关联账号，不能授予跨私聊/群聊的共享权限；选择人物后仍需明确选择账号与会话 scope。

不增加第二个账本、身份库、记忆库、配置保存器或 debug manager。不重做平台协议、不新增依赖、不取消 Bearer、Host/Origin、恢复治理或 ReadGate。以下路径是 v1 冻结名称，均已接线为 GET；字段和错误码以本节及实际响应为准，后续变更需同时更新测试与文档。

## 2. 已接线能力与边界

| 任务 | 当前实现 | 边界 |
| --- | --- | --- |
| 运行摘要 | `GET /api/console` 返回受限 section；`GET /api/runtime`、status 复用 | 不从 UI 推断未回复的根因；无证据显示未知 |
| 连接详情与操作 | `GET /api/bridges`、实例 start/stop/switch | 配置声明、运行、核验、owner 分开；保存/启用/启动/ready 不等价 |
| 配置读取/保存 | `GET /api/settings`、`PATCH /api/settings` + expectedVersion | 复用 CAS 与 metadata，不为任务新设写端点；409 后按字段人工选择 |
| 人物与群目录 | 新增 `GET /api/console/objects`；`GET /api/console/objects/:objectId/contexts` | 真实游标与授权集合绑定；不再依赖截断的 console section；无全局总数 |
| 活动查询/导出 | `GET /api/ledger`、`GET /api/ledger/export` | routeId/userId/from/to/cursor/limit；items + nextCursor；导出仅当前页 |
| 记录详情 | 新增 `GET /api/console/activity/:recordId` | 只返回协议白名单投影；墓碑/删除/拒绝不泄露正文 |
| 记忆 | `GET /api/memories?key=...` 按 memory scope | 只在显式 route/user/scope 下提供入口；identityId 不塞进 key |
| 人格摘要 | 新增 `GET /api/console/persona/effective`；console section 仍保留配置摘要 | effective 是当前解析快照，不是历史回合；失败给 warnings/回退，不冒充生效 |
| 备份与材料验证 | `POST /api/backup`、`POST /api/backup/uploads`、`POST /api/restore/validate` | 上传 ID 是管理器内存 ID；内层 result.ok 才是验证结论；验证≠恢复 |

源码定位：`src/server.js:1424–1489`、`src/console/view.js:978–1287`；旧摘要入口在 `src/console/view.js:195–428` 一带。行号是当前工作树检查点，不是永久 API 文档。`count` 是本次返回长度，不是总体数量；`truncated` 不是下一页游标。

## 3. v1 只读接口

统一遵循：鉴权 → 恢复治理 → 元数据授权与筛选 → 分页 → 允许展示的正文。不先读全量再前端遮蔽。读失败不是空列表；无权限与不存在不以错误细节泄露隐藏对象。游标是 opaque、与查询/授权上下文绑定的遍历位置；授权变化或游标失效时明确拒绝，由客户端重查，不悄悄扩大范围。所有列表有限 limit，无默认全量、无深偏移随机跳页。错误响应统一 `{ok:false,code,error}`（`message` 仅在既有入口保留）；未装配依赖返回 503，不返回空 items。

### 3.1 对象目录与上下文

`GET /api/console/objects?kind=person|group&q=...&cursor=...&limit=...`

- `kind` 省略时按 `person`；`limit` 默认 20、最大 50；`q` 只搜索获准目录的展示字段，不是消息正文搜索。
- 成功：`{ok:true,items:[{objectId,kind,displayLabel,status}],nextCursor}`。`objectId` 是现有身份 id（person）或 route id（group）；无可靠标签时回退 ID。无 `total`。
- 授权和 route scope 在分页前确定；游标绑定 kind、q 与当前授权集合。kind 改变、授权集合变化或游标被篡改返回 400，客户端从头重查。
- 只列有真实会话上下文的 person 与 kind=group 的 route；不从群成员关系推断人物，不把身份绑定当共享授权。

`GET /api/console/objects/:objectId/contexts?kind=person|group&cursor=...&limit=...`

- 成功：`{ok:true,items:[{contextId,kind,displayLabel,routeId,scopeKey,platform,namespace,botAccountId,linkId?,userId?}],nextCursor}`；`kind` 为 `private|group|qzone_thread`，`userId` 是外部账号标识，用于账本筛选，不是内部身份授权。
- person 的上下文只来自真实 platform_links/route/event_locator 元数据；group 的 objectId 即 routeId，返回该群一个上下文。无法可靠确定时 `scopeKey:null`，前端不得显示可写记忆动作。
- 无可用上下文返回 404/明确空态；`contextId` 可定位但不构成鉴权凭证。

前端进入详情前保存目录已应用条件、当前游标历史、滚动和触发焦点；返回后恢复。授权失效则刷新并解释，不恢复隐藏对象正文。

### 3.2 单条活动详情

`GET /api/console/activity/:recordId`。`recordId` 为既有账本 item id，前端不拼接裸数据库路径或猜年份。

- 成功：`{ok:true,item:{id,recordId,routeId,userId,occurredAt,role,source,body,retracted,sourceStatus,deliveries}}`。
- `deliveries` 只含协议白名单 `{id,kind,status,attempts:[{attemptNo,status,errorCode?}]}`；无证据返回 `[]`。sent / failed / unknown / pending 分开，不返回 payload、Cookie、绑定令牌、metadata 或内部绝对路径。
- 查询顺序：event_locator 元数据 → route 的 adminAuditAccess + adminAuditEventVisibility → 仅正文授权才 `ledger.get` → 返回前复查恢复门/route/来源状态。墓碑 `body:null` 且不调用 `ledger.get`；删除/撤权/不存在统一 404；恢复门关闭 503。不得先取正文再过滤。
- 列表进入详情使用同一查询上下文；返回不重新猜页码。原记录现已不可见时说明当前不可用，不用旧缓存继续显示正文。

### 3.3 有效人格

`GET /api/console/persona/effective`，调用既有 `loadPersonaSnapshot({config,...})` 的受控只读投影，不把 raw config 当快照。

- 成功：`{ok:true,available:true,name,source,package,packageLoaded,warnings,promptSummary}`；`configVersion` 仅在真实整数版本存在时返回。
- `source` 为 `builtin|package`；`package` 只给相对路径或 null，`packageLoaded` 区分包是否真正加载；警告泛化，不泄露任意文件内容或绝对路径。
- `promptSummary` 是脱敏截断摘要（≤200 字符），不返回完整 system prompt。此处是当前配置解析结果，不是某历史回合快照；没有回合证据就不声称可回放过去人格。配置或 loader 不可用返回 503，不降级成假名字。

## 4. 已有写接口的客户端契约

全站一份内存草稿：保存原始配置版本与公开基线 B、用户实际改动 D、当前服务端 S。任务页只编辑自己的字段，变更核对显示真实配置路径、旧值、新值及生效方式。本轮实现沿用现有 config schema 与 metadata；原型 `reply.delay` / `group.enabled` 仅为演示，不是新增配置。

409 后取最新 S，但不覆盖 B 和 D。按字段比较：用户未改的保持 S；服务端未改的保留 D；两边已同值无需冲突；双方不同才要求逐字段选择。不为用户自动点击“保留我的”。重新确认后仅提交用户最终选择的改动，expectedVersion 使用 S 的版本，再冲突仍留草稿，不自动循环重发。

数组、对象、实例新增/删除按实际 PATCH 合并语义对账，不假设 JSON Patch；无细粒度安全合并时整体作为冲突单元，由人明确选择。令牌不进回顾明文，不把脱敏星号当新值。秘密已配置状态不能用于比较真实值；有并发改动而值不可知时要求重新输入/明确保留当前，不能用旧空字段覆盖。debug active/closing 期间沿用后端只读门。

新增实例默认关闭。保存、启用配置、启动和就绪是不同状态；即使启用配置已保存，也只有明确的实例操作才发 start。操作结果按现有业务判定，不以 HTTP 200 当成功。切换、停止、模式待重启与未知发送不重放均沿现有契约；浏览器夹具只串联新增→保存→启用→未就绪，不模拟完整切换实现。

## 5. 活动与导出

只维护一份“已应用条件”和游标历史，输入框草稿不等于已应用。新查询成功才切换到第一页，下一页成功才推进历史；失败保留原条件/结果，并用完全相同条件重试。刷新当前页与清空查询是两个动作。在途旧查询结果不能覆盖用户后来提交的新查询。

当前分页仅支持顺序游标和已访问页回退；可显示“已访问第 N 页”和本页条数，不显示假总数、假总页数或随机跳页。原型三页是合成数据，不是服务端支持随机定位的证据。**总数和随机跳页不在本最小提案内，若要求则另定有授权统计与定位方案。**

导出复用现有 ledger/export 和相同授权条件；明确标注导出当前页，不因界面换入口变成全库导出。详情中 userId 的歧义不能由客户端猜测消解，需 route/link 上下文；既有无 route 且账号歧义的拒绝行为保留。

## 6. 本轮实施与验证边界

本轮已修改 `public/`、`src/console/view.js`、`src/server.js` 的四个只读入口，并在 `test/stage8-services/console-api.test.js` 用真实临时 SQLite + ReadGate 做合成测试：对象/上下文游标分页与授权筛选、账本墓碑与删除隐藏、恢复门关闭 503、活动详情拒绝/删除/撤回不先读正文、人格相对包路径与提示词截断、未装配依赖 503。`test/stage8-ui.test.js` 已把九域静态硬断言改为四任务根；假 DOM 业务流程仍跟随前端并行实现。

未验证：全量测试、正式 server/index、真实 QQ/NapCat/付费 AI、真实字体环境、部署与重启。`T03/browser-check.mjs` 只做离线合成样本（1440 浅色 / 375 深色），不下载依赖、不启动正式服务。父合并后应重跑定向测试和浏览器样本，再决定验收数字；不能把本契约或定向子集当成上线证明。
