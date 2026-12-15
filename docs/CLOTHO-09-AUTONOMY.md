# CLOTHO 09 — 统一候选、门与执行器（Autonomy）

## 当前状态

已实现统一 Candidate 信封/校验、统一门、统一执行器、只读候选视图与五个主动生产者的接入，并退役旧 `Autonomy` 的定时生成与 `qzone.publish` 直发路径。默认开关保持不变：初见/群参与/晚安默认关，回访默认开，空间场景维持原有配置语义。没有新增数据库迁移、永久状态表或 UI 入口。

真实模型/NapCat/Qzone 平台未做联调验证；只运行了定向隔离测试与 `node --check`，未运行全量 `npm test`/`npm run check`，未启动服务或真实账号。

## 模块

| 文件 | 职责 |
| --- | --- |
| `src/hub/candidates/catalog.js` | 能力目录、Candidate 信封、稳定 ID、校验/归一与只读视图；拒绝正文/秘密/伪造授权字段 |
| `src/hub/candidates/gate.js` | 统一门：固定阶段顺序、缺失检查 fail-closed、聚合版本与可审计拒绝原因 |
| `src/hub/candidates/executor.js` | 统一执行器：重新校验信封/放行记录/过期/到期后，仅通过 `Stage3Hub.runWork` 执行门后回调 |
| `src/hub/candidates/service.js` | 生产者登记、`evaluate/run/view/viewAll`；只读视图不执行 |
| `src/hub/candidates/integration.js` | 场景共用的门上下文、只读作息/预算检查辅助 |
| `src/hub/candidates/index.js` | 公共导出 |

## 信封与门

Candidate 包含 `candidateId`、`candidateVersion`、`kind`、`capability`、`producer`、`route/accountId/routeId`、人格描述（`personaId/bindingRev/packageRev/bindingActive/personaSource`）、`target`、`intent`、`evidenceRefs`、`sourceKeys`、`dedupeKey`、`dueAt/expiresAt`、`status`、`templateRef`、`metadata` 等字段。模板/元数据禁止正文、密钥、Cookie、授权字段；能力必须是目录中已登记项。

能力目录：`first_contact`（模板）、`group_participation`（模板）、`followup`（生成）、`goodnight`（模板）、`space_publish`（生成）、`space_comment`（生成）、`space_like`（模板）、`space_browse`（只读观察）。

统一门固定顺序：

1. 信封校验（能力/生产者绑定、隔离字段、过期/到期）；
2. 来源/名单/关系检查（`ReadGate`、`governance` 来源快照、路由与权限）；
3. 作息/时间窗（复用 Stage3 `rhythm` 权威）；
4. 预算/动作槽/容量（只读探测，不预占、不扣费）；
5. 幂等/冷却/去重（各能力既有持久状态）；
6. 人格版本（绑定/包修订/来源不匹配时拒绝未 claim 候选）；
7. 能力可用性（平台能力、模型门槛 demo/密钥/预算）；
8. 模板完整（模板型能力不需要 `templateRef` 时按能力定义校验）。

门拒绝发生在模型调用、预算计费、claim 与发送之前；拒绝结果仅含安全原因码/摘要。

## 执行与状态映射

执行器只接受与放行记录匹配的候选，重新检查过期/到期，然后调用 `Stage3Hub.runWork(workOptions, work)`；真实动作槽、预算、作息、来源与幂等仍由 Stage3 与各业务作用域在发送边界复核。发送仍只经 Gateway（聊天）或 QzoneEdge（空间），不新增消息/平台路径。

状态复用既有持久化，不建立第二套永久状态机：

- 初见：生命周期 `pending/sending/sent/cancelled/suppressed/expired` 与既有持久状态；
- 群参与：既有 pending/cancel 生命周期；
- 回访：既有 follow-up 计划、claim 与固定窗口；
- 晚安：既有 `GOODNIGHT_CLAIM_STATES` 原子 claim 与周期记录；
- 空间：既有 Qzone intent `generating/sending/accepted/unknown`；`unknown` 不重放、过期不补发、重启不续命。

`Stage3Hub` 仅新增只读候选探测（预算/平台能力/恢复就绪/路由忙）供门使用，不改变既有 `runWork` 语义。

## 生产者接入

`src/index.js` 创建 `candidateService` 并注入 qzone 场景、follow-up、初见、群参与与晚安；各生产者保留原路径作为未注入依赖时的兼容路径（例如既有单元测试），生产装配统一走候选服务。

- 初见/群参与/晚安：本地模板候选，0 模型调用；放行后执行原业务逻辑与原子/生命周期状态；
- 回访：生成型候选，仅门通过后在执行器内调用既有模型能力；固定窗口与 `unknown` 语义沿用原状态；
- 空间：`space_publish/space_comment` 生成型，`space_like` 模板型，`space_browse` 仅只读观察不授权点赞/评论；feed/帖子 like/video 能力未安装时门拒绝且不产生模型/平台调用；QQ `send_like` 不等同帖子 like。

## 旧 Autonomy

`src/autonomy.js` 已移除 `qzone/chat/weather/stage3` 注入、定时器、`#generateAndPublish`、直接 `qzone.publish` 与无 Stage3 回退。`init()` 只读旧 `data/autonomy.json` 用于迁移/状态展示，`tick()` 返回 `candidate_only`，不补发旧计划、不创建定时器、不写旧状态。`src/index.js` 只保留 `stop()` 调用，不再转发旧直发入口；显式 `qzonePublisher` 工具通道仍由 `src/index.js` 提供给 Engine 工具调用，后台生产者不调用它。

## 公共 API

```js
import {
  buildCandidate,
  validateCandidate,
  candidateView,
  createCandidateGate,
  createCandidateExecutor,
  createCandidateService,
} from "./src/hub/candidates/index.js";

const service = createCandidateService({ stage3 });
service.register({ id, capability, produce, gateContext, execute? });
await service.run(producerId, context);
await service.view(producerId, context);
await service.viewAll(context);
```

`view`/`viewAll` 是只读解释视图；本任务未新增 HTTP 管理入口（没有合适既有路径，未改 UI），管理面可经模块 API 读取。`src/config.js` 未新增候选配置键；场景开关继续由既有配置与各生产者门上下文决定。
