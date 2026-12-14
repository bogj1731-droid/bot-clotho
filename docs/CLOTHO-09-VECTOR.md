# CLOTHO 09 — 可选语义检索（Vector）

## 范围与当前状态

本任务实现 09-Vector 的独立边界：未完成主配置/宿主/召回编排接线（这些文件不在 T09 写权限内）。`src/vector/` 与 `src/extensions/vector-provider.js` 提供可独立验证的配置、模型命名空间、派生向量库、记忆来源适配、检索服务与 embedding 供应商，默认关闭，不自动启动索引或重建。

未接线意味着现有聊天、关键词/关系回忆与 ReadGate 行为未被改动；关闭、扩展缺失、预算不足或任何失败都不产生“伪成功”命中，调用方应将非 `ok` 结果按降级处理。

## 模块

| 文件 | 职责 |
| --- | --- |
| `src/vector/config.js` | `normalizeVectorConfig(raw)`、`isVectorPurposeAllowed`；默认 off，显式 backend/provider/model/revision/dimension 与远程边界 |
| `src/vector/model-key.js` | `buildModelKey` / `parseModelKey`；模型空间含 provider、model、revision、dimension、normalization |
| `src/vector/vectors.js` | L2 归一化、float32 BLOB 编解码、余弦距离 |
| `src/vector/store.js` | 独立派生 SQLite `VectorStore`；仅 ID/版本/内容哈希/模型空间/向量/内部账本；可选 sqlite-vec 动态加载 |
| `src/vector/memory-source.js` | 复用 MemoryStore eligible/read 与 ReadGate 的来源适配；默认只提取 claim 的 `predicate: scalar` 文本 |
| `src/vector/service.js` | `VectorService`：权限先筛、覆盖检查、查询/索引、预算降级传播、取消、显式重建与状态 |
| `src/extensions/vector-provider.js` | `VectorProvider`：local/remote embedding、限额、超时/取消、BudgetService 预占/结算、结构化降级 |
| `src/vector/index.js` | 公共导出汇总 |

## 配置边界

`normalizeVectorConfig` 消费调用方传入的原始配置对象（主配置键与加载未在本任务接线）。默认被归一化为 `status: "off"`、`reason: "disabled"`。

主要字段：

- `enabled`：必须显式为 `true` 才可能进入 ready；默认 `false`。
- `backend`：`off`（默认）/`local`/`remote`。
- `provider`、`model`、`revision`、`dimension`：模型空间分量，均为 ready 必需。
- `normalization`：默认 `l2`；其他值不进入 ready。
- `modelKey`：可显式给出，但必须与各分量推导一致，否则 `status: "unavailable"`、`reason: "model_key_mismatch"`。
- `minSimilarity`：有限数，范围 `[0, 1]`，默认 `0.72`。
- `currency`：默认 `CNY`；可由远程配置给出。
- `timeoutMs`：`10..120000`，默认 `15000`。
- `limits`（括注合法范围）：`maxBatchTexts` 1..256=16、`maxBatchChars` 256..200000=24000、`maxQueryChars` 1..32000=4000、`maxAllowedEntries` 1..10000=1000、`maxQueryCandidates` 4..2000=200、`maxBatchesPerRun` 1..100=4。
- `remote`：必须显式给出 `endpoint`（http/https）、`allowedPurposes`（`index`/`query` 子集）、`priceMicrosPerMillionTokens`（非负安全整数）；`apiKey` 可选但不会出现在状态/日志/返回中，不复用聊天密钥。`remote.timeoutMs` 可覆盖全局超时。

`isVectorPurposeAllowed(config, purpose)` 仅在 ready 时为真；local 允许两种用途，remote 必须同时在 `allowedPurposes` 中。

## API 契约

```js
const store = await VectorStore.open({ filePath, loader, now });
const provider = createVectorProvider({ config, budget, fetchFn, localTransport, ... });
const service = createVectorService({ config, store, source, embedder: provider });

await service.search(access, {
  allowedIdsAndRevs: [{ id, rev }],
  query,
  limit,
  modelKey,
  signal,
});
await service.indexPending(access, { maxBatches, signal });
await service.planIndex(access, { limit });
await service.startRebuild(access, { limit, maxBatches, signal });
service.enqueueChanged({ personaId, entries: [{ id, rev }] });
service.status({ personaId });
```

`search` 返回 `{ hits: [{ id, rev, similarity }], status, reason, ... }`，不返回正文、endpoint、密钥或费用细节。仅当 `status === "ok"` 时表示完整结果；`partial`、`deferred`、`unavailable`、`off` 均为降级结果。

### 权限与一致性顺序

1. 仅接受调用方（03/ReadGate 侧）给出的 `allowedIdsAndRevs`，先去重并按 `maxAllowedEntries` 截断；超限为 `partial`/`allowed_truncated`。
2. 使用当前 `access` 经 `source.readCurrent` 复查权限与当前修订；未授权/已变化/已撤回条目不进入向量候选或模型文本。
3. 用当前内容哈希检查覆盖；无覆盖不请求 embedding（`index_missing`），部分缺覆盖为 `partial`/`index_incomplete`。
4. 仅在合法当前子集内计算相似度并应用 `minSimilarity` 与 `limit`。
5. 返回前再次复查权限、修订与内容哈希；不匹配候选被丢弃并标记 `partial`/`stale_vectors`，不返回旧正文。
6. `modelKey` 不匹配返回 `unavailable`/`model_key_mismatch`；不使用其他模型空间的向量。

### Provider 与预算

- provider 输入 `embed({ purpose, modelKey, texts, requestId, signal })`；输出包含 `{ vectors, status, reason, usage, actualTokens, actualMicros, budgetStatus, requestState }` 等结构化字段。
- `estimate({ purpose, texts })` 仅本地估算 token/费用，不发请求；无法确定时 `known: false`、数值为 `null`，不把未知当 0。
- 远程请求先由 `BudgetService.run` 预占；默认用途桶为 `query → passive`、`index → background`（可注入 `bucketByPurpose`）。不允许用途、预算不足或超限时在请求前返回降级。
- 结算按实际 usage 计算；usage 未知时 `actualMicros`/`actualTokens` 保持 `null`（仅价格明确为 0 时金额确定为 0）。未知结果不重试、不伪造成功。
- 超时与 `AbortSignal` 取消均返回结构化结果；本地传输与远程 fetch 都受 deadline 约束。

## 派生库与失败边界

`VectorStore` 使用独立 SQLite（测试中为临时目录 `vectors.sqlite`），不把解密前正文写入派生库；表只保存向量记录、任务引用 `(persona,id,rev,modelKey)` 与内部调用账本。默认 loader 动态导入可选 sqlite-vec 并验证扩展；扩展缺失或加载失败时：

- 关闭/未启用的能力保持 `off`，不阻断关键词/关系回忆；
- `commitVector` 等基础写入仍可用于降级测试，但覆盖查询/距离检索拒绝执行并返回 `VECTOR_STORE_UNAVAILABLE`；
- 服务层把缺失扩展/缺失索引转为不可用或缺失降级，不抛假命中。

词法/关系回忆路径在本任务没有改动；上层接线时应把向量结果视为可选附加项，任何非 ok 状态都回退现有回忆。

## 索引与重建

- 变更钩子 `enqueueChanged` 只登记引用，不读正文、不发请求；重复引用会被去重。
- `indexPending` 每轮受 `maxBatches`/批量上限约束；已覆盖同修订、同哈希、同模型空间的引用会跳过，不重复付费。失败任务标 `blocked` 不自动重试；预算不足或取消保留 `pending`；修订变化会移除旧引用并为当前修订重排。
- `planIndex` 只读给出合法范围、覆盖/缺失量、pending/blocked 与估算费用（未知保持 null）。
- `startRebuild` 是显式入口，补差集后处理有限批次；构造、服务启动或恢复不会自动触发。
- 写回向量前再次复查当前权限/修订/内容哈希，陈旧结果丢弃，不把旧向量当新修订。

## 验证与未验证项

定向测试：`node --test test/clotho-09-vector.test.js`，9 项通过、0 失败、0 跳过（日志见 `.harness/runs/clotho-development-v1.0/T09/tmp/test-run-6.log`）。测试只用临时目录、合成事实、假 embedding、假 sqlite-vec loader；不触网、不读真实数据。相关文件均通过 `node --check`。

真实未验证（标记 unknown，不冒充已上线）：

- sqlite-vec 真实扩展未安装/未加载；测试验证的是相同查询契约的假扩展；
- 真实本地或远程 embedding 供应商、网络错误细类、真实账单与限流未验证；远程协议按常见 `{model,input,encoding_format}`/`data[].embedding` 或 `embeddings` 形态实现并有假响应测试；
- 主配置加载、宿主 capability、03 召回编排与生产启动接线不在 T09 写范围，尚未完成；当前仅模块级默认关闭与未接线状态；
- 未运行全量测试、未做真实平台/浏览器验证。

## 集成待办（后续任务/主代理）

1. 在允许写主配置/宿主的任务中接入 `normalizeVectorConfig`，确保默认 `enabled: false` 且远程凭据独立配置。
2. 召回侧（03）在获得 `allowedIdsAndRevs` 后仅在 vector ready 且显式开启时调用 `service.search`，非 ok 状态直接沿用词法/关系结果；依据 `similarity` 自行应用权重（本模块不实现 0.65+0.25×similarity 的排序融合）。
3. 记忆写入/修订后调用 `enqueueChanged` 或显式重建，使用 background 预算与取消信号；不要在启动时自动全量重建。
