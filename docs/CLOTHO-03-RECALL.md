# CLOTHO-03：授权回忆服务

本文件记录 `src/recall/` 的接口、权限与只读约束、排序公式、配置和当前接线边界。实现只服务“读取已经授权的记忆/历史”，不提供发送、改好感、授予权限或修改记忆的接口。

## 交付范围

- `src/recall/config.js`：`memory.association` 默认值与归一；非法值降级为仅直查并标记 `partial`。
- `src/recall/match.js`：查询意图（精确引用、历史查询、追问、谓词过滤）与直查匹配；复用 `src/search.js`。
- `src/recall/ranking.js`：时间衰减、重要度项与可复算排序。
- `src/recall/graph.js`：有向关系边正反向遍历、阈值/环路/证据组校验。
- `src/recall/handoff.js`：模型视图裁剪、来源快照与版本合并。
- `src/recall/service.js`：唯一入口 `RecallService`（`recall`/`prefetch`/`snapshotIsCurrent`）。
- `src/search.js`：`searchMatchQuality` 与引用解析供直查使用。
- `src/chat/tools.js`：`recall` 工具参数校验与运行时 hooks；模型只拿到裁剪视图。

**未包含**：`src/engine.js`、`src/chat/context.js` 的宿主接线（不在本任务写范围），真实平台历史适配器，以及 01 `MemoryStore` 的字段适配器。详见“当前接线边界”。

## 入口契约

```js
const result = await service.recall(access, {
  query,            // 必填，1..500 字符
  source: "auto",   // auto | memory | history；默认 auto
  mode: "explicit", // prefetch | explicit | follow_up；默认 explicit
  limit,            // 1..50；explicit 默认 10；prefetch 默认 memory.maxInjected
  asOf,             // 可选 time，用于 history 时态；选版前先过当前授权
  memoryKey,        // 旧仓储记忆键
  conversationKey,  // 当前会话历史键
  charBudget,       // 可选，非负整数
  scopeKeys,        // 可选，传给 factsProvider
});
```

返回 `{ found, source, results, snapshot, partial, hint? }`：

- `source`：实际来源 `memory | history | none`；`history` 时带 `origin: "local" | "platform"`。
- `results[]`：每项保留 `id, rev, anchorId, predicate, speaker, factState, time, supportSet, path, text, role, tense, direct, exactReference, quality, q, tier, lexical, score, importance, importanceTerm, decay, ageDays, halfLifeDays, halfLifeClass, temporalState, explain, kind`。
- `snapshot`：本轮结果与证据组版本快照 `{ takenAt, asOf, access, items, supportSets, sources, keys }`；同时以不可枚举属性 `__sourceSnapshot` 暴露给宿主。
- `__recallView`：不可枚举的裁剪模型视图 `{ found, source, partial, results: [{ ref, text, role, tense, why? }], hint? }`，不含 id、版本、路径、分数、证据组或来源版本。
- `partial`：授权/证据组不足、provider 异常、配置非法、快照失败、来源过滤缺失等降级时为 `true`；不抛出给调用方。
- `hint`：空结果/降级时的用户向说明；服务不编造内容。

`source=memory` 只查长期记忆，绝不读取历史；`source=auto` 在没有记忆候选时才回退本地历史，再回退平台历史；`source=history` 只查当前会话授权历史。平台历史必须经过 `gate.filterRemoteHistory`，缺失该能力时结果不可用并标 `partial`（不能确认来源就不采用）。

`prefetch` 受 `memory.maxInjected` 限制，`maxInjected=0` 时直接返回空结果与关闭提示；显式 `recall` 不受该上限影响。所有路径的读取都不调用 `touch`，写入字段不属于本模块。

## 授权与只读

- `access` 由宿主调用 `makeAccessContext` 生成（需要 `routeId`、`purpose`、`identityVersion`、`permissionVersion`）；`purpose` 必须是 `chat | recall | memory | media_prompt`。
- 事实对象、关系边都逐个通过 `canRead(access, record)`；撤回/删除/失效来源、不可见受众、版本不匹配都在排序前排除。
- 事实对象与边必须带非空证据组/来源；缺失时跳过并标 `partial`。
- `asOf` 只改变版本选择（当前/历史/过去时），**不能绕过撤权**，因为授权过滤发生在选版之前。
- 旧仓储调用固定传 `touch:false`；服务没有发送、改好感、授予权限、记忆写入方法。读取不更新 `lastConfirmedAt` 或任何时间字段。
- 关系只在授权后的同一图内展开；`supportSet` 合并被关联对象与每一跳边的证据组；公开结果路径不包含内部来源快照字段，来源版本只进入 `snapshot`。

## 查询与关系规则

查询经 `parseRecallIntent` 与 `searchMatchQuality` 处理：

- `Q` 质量：引用/ID 精确命中 `1.00`；完整归一化短语包含 `0.90`；至少一个有效词项命中 `0.75`；泛词（`上次`、`群里`、`谁`、`的` 等）不会单独产生命中。
- 关系谓词与默认权重：`mentions`（发言→对象）`0.75`、`plans_to_join`（答应参加→约定）`0.9`、`participated`（参与者→已发生活动）`0.9`、`subject_of`（主题/地点→活动）`0.75`、`follows_up`（后续→原事项）`0.9`。
- 延展质量 `Q_child = Q_parent × weight`；低于 `minEdgeScore`（默认 `0.55`）丢弃。同一 `(id, rev)` 只取最高 Q；方向保持原边，角色按起点/终点区分；已访问对象+版本去环；两端都直达时同一边不重复计数。
- 扩展深度：普通显式/预取最多 1 跳；`follow_up` 模式或显式追问最多 2 跳。
- 总排序：`score = 0.70×Q + 0.15×I + 0.15×D`，`I = clamp((importance−1)/9, 0, 1)`，`D = 2^(−ageDays/H)`。`ageDays` 优先用 `lastConfirmedAt`，其次 `learnedAt/createdAt/updatedAt`，再其次 `occurredAt`；未来时钟取下限 0。半衰期默认临时/当前 7 天、事件 45 天、稳定偏好 180 天（`temporalClass` 识别 `temporary/current/state/...` 与 `stable/preference/fact/...`；其他归事件）。
- 并列顺序：`exactReference` 优先，其次 score，再其次 direct，然后最近确认时间，最后稳定 id 与发现顺序。
- 选中：先按 `limit` 截断；非直接关联项最多 `memory.association.extraItems` 项（直接结果不计入该名额）；超出 `charBudget` 时从末尾移除，优先移除最弱的非直接关联项。
- 解释：`explain` 来自边自身 `explain/reason`，否则用角色+谓词默认说明；只进入已授权结果和裁剪模型视图，不输出内部 id/版本/分数/路径。

## 配置

`resolveRecallConfig(config)` 读取 `config.memory`：

```json
{
  "memory": {
    "enabled": true,
    "maxInjected": 10,
    "maxPerKey": 50,
    "association": {
      "enabled": false,
      "extraItems": 2,
      "minEdgeScore": 0.55,
      "halfLifeDays": { "temporary": 7, "event": 45, "stable": 180 }
    }
  }
}
```

- `association.enabled` 默认 `false`；未验收前只做关键词/引用直查。
- `extraItems` 整数 0–4；`minEdgeScore` 数值 0–1；半衰期各 1–3650 天（可用 `current`/`preference` 别名）。任一非法字段会单独回退默认值，同时整体 `associationValid=false`、联想禁用；已提供的其他合法字段仍保留。
- `maxInjected` 整数 0–50（默认 10，0 关闭预取）；`maxPerKey` 整数 1–500（默认 50）。

## 模型视图与发送前交接

`toModelRecallView(result, { maxChars = 500 })` 只保留 `ref/text/role/tense/why` 与提示；`withModelRecallView` 给结果挂不可枚举 `__recallView`。`buildRecallSnapshot` / `mergeSourceVersions` 生成来源和证据组版本快照（同一来源取最小版本），供宿主在生成前与每次发送前复查。

宿主应在使用前按快照内 `items[].id/rev/supportSet/sources` 与当前授权/来源版本比较；已变化项必须退出未发送内容，已发送事实不伪回滚。`service.snapshotIsCurrent(snapshot)` 在 gate 提供 `snapshotIsCurrent` 时才可判断，否则返回 `false`。

## 当前接线边界（未验证项）

- **`src/engine.js` 与 `src/chat/context.js` 尚未接线**：本任务写范围不含这两个文件。当前系统不会自动在提示词中预取回忆；宿主须自行注入 `RecallService` 并接入上下文构建与发送前复查。
- **01 `MemoryStore` 适配未包含**：`factsProvider` 期望 `canRead` 兼容对象（`source/status/audience/supportSet` 为数组或字符串）和文本字段；`MemoryStore.eligible/read` 返回的元数据是 `supportSet` 对象且不含正文，需由宿主/后续任务适配（映射 `supportSet.setId`、`value`、受众与来源版本）后才能直连。
- `store.memories/searchHistory` 旧仓储路径可用，但必须提供 gate（`filterMemoryRows`/`filterHistoryRows`/`captureSnapshot`），否则拒绝读取并标 `partial`。
- 平台历史、真实账号、OneBot 适配与正式数据根未测试；按项目约定标为 unknown。`engine` 接线前，PRD 中“上下文自动交接/自动注入顺序”只完成了服务与快照能力，不等同于真实模型表现。
- 本轮仅运行自有定向测试与必要 `node --check`，未运行 `npm test`/`npm run check`/全量测试，也未改动 01–02、发布、权限或真实运行数据。

## 定向测试

`test/clotho-03-recall.test.js` 覆盖：配置归一/非法降级、泛词与引用、关系方向/角色/阈值/多路径取最大/环路、衰减与排序并列、授权受众与脱敏、只读不改字段、版本与 `asOf` 撤权、`limit`/补项/预取/字符预算、来源回退、失败降级、快照/模型视图/旧仓储、工具运行时、接口面只读。结果记录见 `.harness/runs/clotho-development-v1.0/T03/self-test.md`。
