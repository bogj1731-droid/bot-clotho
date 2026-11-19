# Bridge P5 实施记录：最小管理体验与 CAS/脱敏接入

> 阶段末状态：FINAL-FIXES 已按用户批准的定向范围收敛四处缺口（重连target代次、跨实现回执
> 关联、模式保存生效/重启门、空间发布捕获target），合成样本 4/4 且既有 P4 回归 6/6；仍未做
> 真实浏览器/完整应用/真实 QQ 联调，不宣称真实后端已可用。唯一新增边界核对及F1–F4定点收敛已完成；主补齐发送异步授权门后的target传递，原4项受影响样本再通过。以下为修复前 P5 代码与合成检查点
> （2026-11-17）：设置页 Bridge 管理、实例启停/切换、能力/连接/核验/owner 分栏、CAS 与 debug
> 锁、token 保留与脱敏已接入现有控制台。
> **未打开真实浏览器、未启动完整应用、未连接真实 LLBot/Lagrange/NapCat、未做真实账号核验或外发。**
> 本文只记录实际发生的事实，不把 `node --check`、fake manager 或直接 handler 调用当作真实后端/浏览器通过。

当前设置页的导航和操作反馈已在后续[控制台改版](CONSOLE-UI-DESIGN.md)中更新。该批隔离 Chromium 用合成数据验证了模拟启动未就绪时的失败提示，不改变下方 P5 的历史结果，也不是 P6 真实后端验收。日常操作看[维护指南](MAINTENANCE.md#当前指南bridge-与人格升级)，下方行号属于当时检查点。

## 1. 范围与历史

P5 按 `docs/BRIDGE-DEVELOPMENT.md` 的 P5 范围实现：复用既有设置页、Bearer/Host/Origin 边界、
配置 CAS 与 debug 锁，不新建管理系统、不新增依赖、不改 DSH GUI、不做 P6 真实账号联调。

此前一次 P5 实现尝试在写入阶段被文件范围权限拒绝而停止，留下 4 个未经验证的产品文件，
没有可复用的测试/交接结论。本次 P5-RESUME 接管这些文件，重新核对、补齐最小修复和定向验证；
旧任务目录 `.harness/bridge-implementation/P5/` 的 task/finished 保持只读，旧拒绝与恢复过程不被抹除。
旧结论不因本次通过而自动变成“当时已通过”。

## 2. 实际改动清单

本次 P5-RESUME **实际编辑的产品文件只有 1 个**；其余三个产品文件是上游 P5 未验证产出，
本次只做只读核对、语法检查和路由级测试，没有整篇重写。

| 文件 | 本次动作 | 关键内容 |
| --- | --- | --- |
| `public/bridge-helpers.js` | 修改 | 第 1–2 行 `BRIDGE_MODULE_IDS`/`BRIDGE_MODULE_LABELS` 由 `const` 改为 `export const`，修复 `public/app.js:2–3` 具名导入的模块链接错误 |
| `public/app.js` | 未改，已核对 | 设置页 Bridge 编辑器、状态渲染、动作调用、409 刷新与初始化接线 |
| `public/index.html` | 未改，已核对 | 状态 panel 与实例设置 fieldset；9 个 `id` 与 app.js 查询一一对应 |
| `src/server.js` | 未改，已核对 | `GET /api/bridges`、`POST .../start|stop|switch`、PATCH settings 的既有路由 |
| `src/config.js` | 未改，已核对 | P4 已有的 `bridges` 校验、CAS、空 token 保留与 `publicConfig` 脱敏 |
| `src/index.js` | 未改，已核对 | 真实 `createBridgeManager`、primary adapter、`createWebServer` 注入与 `configChanged` reconcile |
| `test/bridge-p5.test.js` | 新增 | 5 个合成样本，覆盖默认关闭、脱敏、CAS/debug 锁与业务失败提示 |
| `docs/BRIDGE-IMPLEMENTATION-P5.md` | 新增 | 本文件 |
| `docs/BRIDGE-DEVELOPMENT.md` | 最小更新 | 状态标题、11.4 P5 记录、未完成项改为 P6/浏览器未验 |

## 3. 页面与交互

- 设置页“Bridge 平台实例”（`public/index.html:1095`）可选择 `legacy`/`managed`、填写空间实例 ID、
  逐实例编辑 `moduleId`/URL/token/预期账号/namespace/enabled；添加按钮生成默认关闭实例。
- 状态 panel（`public/index.html:634`）分开显示：模块能力声明、每实例声明启用/运行/就绪/owner/
  连接/账号核验/代次/epoch/token 是否配置/错误；不再用单一“已连接”概括。
- `public/app.js:1146` 从配置回填编辑器；`public/app.js:1185` 创建实例行；`public/app.js:1269`
  收集草稿；`public/app.js:1321` 读取 `/api/bridges`；`public/app.js:1452` 渲染状态；
  `public/app.js:1481` 执行 start/stop/switch；`public/app.js:1730` 汇入配置 PATCH；
  `public/app.js:1992` 应用返回并刷新基线；`public/app.js:2025` 保存。
- 动作按钮的结果由 `public/bridge-helpers.js:362` 的 `bridgeActionOutcome` 判定：
  - start 必须 `data.ok === true` 且 `data.ready === true`；否则提示“启动请求已返回，但实例未就绪…未视为成功”。
  - stop 必须 `data.ok === true` 且 `data.running === false`；否则提示“停止请求已返回，但实例仍在运行；未视为成功”。
  - switch 必须 `data.ok === true` 且 `result.status !== "failed"`；失败显示原因，
    `oldInFlightUnknown` 时明确“未重放”。
  - HTTP 200 从不单独作为成功依据；动作后重新拉取状态。
- 保存后不把 `enabled` 当已启动，也不把保存的 `bridges.mode` 当已生效。`src/index.js:2597–2603`
  的 `configChanged` 会调用 `bridges.reconcile()`；模式变化只进入待重启门，页面以
  `running/ready/owner/verification` 实际状态为准。`status.requiresRestart` 为 true 时显示
  “配置已保存但未生效，请手动重启服务”，旧模式拒绝新动作，不显示 ready。
- 409 保存冲突（`public/app.js:2025`）：重新 `loadSettings()` 并提示“冲突：已重新读取最新配置”、
  “未覆盖他人的修改，请重新确认后再保存。”，不盲覆盖。
- 移除实例只从配置删除；已有历史、审计与在途事实不删除、不重放（页面文案与 P4 边界一致）。

## 4. API 与实际业务返回

### GET `/api/bridges`（`src/server.js:922`）

- 未装配 manager：HTTP 200，`{ok:false,available:false,reason:"服务端未装配 Bridge 管理",modules}`。
- 已装配：HTTP 200，`{ok:true,available:true,mode,declared,status,modules}`；
  `declared` 来自 `publicConfig(configEffective())`，不含 token。
- `status` 为 manager 的 `status()`；managed 空列表时 `instances:[]`，不会回落 legacy。

### POST `/api/bridges/instances/:instanceId/start|stop|switch`（`src/server.js:950`）

- 请求边界沿用 Bearer、Host/Origin 校验；无 manager 或动作方法返回 503 `BRIDGE_UNAVAILABLE`。
- start（`src/server.js:1019`）：HTTP 200，`{ok:true,action:"start",instanceId,ready,instance,status}`。
  `ok` 表示请求被接受；**`ready` 是真实业务状态**，为 `false` 时前端必须判失败。
- stop（`src/server.js:1032`）：HTTP 200，`{ok:true,action:"stop",instanceId,running,instance,status}`。
  `running` 仍为 `true` 时前端判失败。
- switch（`src/server.js:1045`）：HTTP 200，`{ok,action:"switch",instanceId,result,status}`；
  `ok` 仅在 `result.status` 为 `switched` 或 `already-owner` 时为 `true`。
- 错误经 `src/server.js:485` 映射：`BRIDGE_INSTANCE_NOT_FOUND`→404；
  `BRIDGE_INSTANCE_DISABLED`/`BRIDGE_SWITCH_*`/`account-in-use`/`account-mismatch`→409；
  legacy 下动作→400 `BRIDGE_MANAGED_ONLY`；其他→500，消息经脱敏与截断。

### PATCH `/api/settings`（`src/server.js:1350`）

- debug 活跃→409 `DEBUG_CONFIG_LOCKED`；`expectedVersion` 非正整数→400；
  patch 含 `version`/`schemaVersion`→400；CAS 冲突→409 `VERSION_CONFLICT`；
  校验失败→400 `VALIDATION_ERROR`。
- 成功→200 `{ok:true,version,config:publicConfig(saved),effectiveAt,transportRestartRequired}`，
  随后 `configChanged(saved)` 注入真实 `onConfigChanged`。

## 5. CAS、token 与脱敏

- 保存仍走 `src/config.js:1886` 的 `saveConfig`：读当前版本→比对 `expectedVersion`→
  `deepMerge`→版本 +1→`preserveBlankSecrets`→原子写；冲突抛 `ConfigVersionConflictError`。
- 空 `transport.token` 由 `src/config.js:1802` 按 `instanceId` 保留旧值（缺失时按索引）；
  已存在的真实 token 不会因为页面回填空值而被清空。
- 遮敏星号（`[redacted]`、`<redacted>`、全 `*`/`•`/`·`）在
  `public/bridge-helpers.js:42` 归一为 `""`，不会被当成新 token 保存。
- `publicConfig`（`src/config.js:1921`）递归删除 `secret`/`apikey`/`token`；
  `/api/bridges` 的 `declared`、`/api/settings` 的 `config` 均经过它。
- 实例状态只暴露 `hasToken`，页面显示“已配置（不回显）/未配置”；
  错误消息经 `redactSecrets`。测试样本确认响应文本不含 secret。
- 前端比较基线时用 `bridgeBaselineConfig`（`public/bridge-helpers.js:155`）把 token 归一为空，
  避免无操作保存因 token 被剥除而制造伪差异；真实差异仍按字段提交，空 token 由服务端保留。

## 6. 真实装配核对（只读）

- `src/index.js:1525` 用真实 `getConfig/logger/guardSend/guardAction` 创建 `createBridgeManager`；
  `src/index.js:1531` 把 `bridges.primary` 作为唯一 OneBot adapter。
- `src/index.js:2612–2637` 创建 Web 服务时注入 `adapters: { qq, onebot: bridges }` 与
  `configChanged: onConfigChanged`（`src/index.js:2627`）。
- `src/index.js:2597–2603` 配置变更时执行 `bridges.reconcile()`（实例对齐、模式变化待重启门）
  并刷新 qzone route；
  `src/index.js:2551–2576` 重连/状态也走 manager。
- 因此管理 API 的 manager 与生产 OneBot 传输是同一对象，不是只给 fake manager 开的路由；
  该结论来自代码核对，**未启动真实应用验证**。

## 7. 验证结果

只运行 P5 直接相关的最小集合，未跑全量：

- `node --check public/bridge-helpers.js` → exit 0
- `node --check public/app.js` → exit 0
- `node --check src/server.js` → exit 0
- `node --check test/bridge-p5.test.js` → exit 0
- `node --test test/bridge-p5.test.js` → 5/5 通过，0 失败，0 跳过，exit 0
- `node --test test/config.test.js`（既有配置/CAS/空密钥/脱敏子集）→ 8/8 通过，exit 0

`test/bridge-p5.test.js` 的 5 个样本：

1. 新实例默认关闭；空白/星号/`[redacted]` token 归一为空；真实 token 保留；
   隐藏字段按 id 继承；managed 空态明确“不会回落到 legacy”。
2. start/stop/switch 的 HTTP 200 与真实业务结果分开判定；失败/unknown 不提示成功。
3. `GET /api/bridges` 在 managed 空实例下返回声明、状态与模块；声明不含 token，响应文本不含 secret。
4. start 返回 `ready:false`、switch 返回 `status:"failed"` 时，前端 helper 判失败并保留原因。
5. PATCH settings：旧版本 409 不覆写；debug 活跃 409 且不写盘；空 token 保存后保留真实值；
   `publicConfig` 不含 token。

首败与修正：没有产生 red test。缺失的具名导出是在首次运行前的静态导入核对中发现并修复的，
如实记为“测试前修正”；测试初版漏导入 `bridgeBaselineConfig`，补入并增加基线去 token 断言后重跑通过。

## 8. 未验证与限制

- 未打开浏览器、未加载完整页面、未执行 app.js 的 DOM 运行时；`node --check` 只证明语法，
  9 个 `id` 只做了静态存在性核对，不代表布局、事件或交互在真实浏览器通过。
- 未启动 `src/index.js`、未监听端口、未启动正式控制台；真实 `index → server → 页面` 链路
  只做了源码核对，不是端到端运行证据。
- 未连接真实 LLBot/Lagrange/NapCat，未登录、未收发、未核验真实账号、未验证 owner 切换与在途结算。
- 未运行全量测试、未跑 P1–P4 全套；`test/config.test.js` 只覆盖配置/CAS/脱敏的既有子集。
- 安装/首次配置文档未在 P5 展开；P6 真实账号、外发、空间 Cookie 仍按 `docs/BRIDGE-DEVELOPMENT.md` 单独授权。
- 旧 P5 的权限拒绝与本次恢复过程保留在任务目录与 `docs/BRIDGE-DEVELOPMENT.md` 的记录中；
  旧 P5 未完成事实不被改写。

## 9. 回滚/停止方式

- 只回滚本阶段：把 `public/bridge-helpers.js:1–2` 恢复为 `const`（会重新引入导入错误）、删除本文件与
  `test/bridge-p5.test.js` 即可；但不要用 git checkout 假装历史数据或旧 P5 结论也已回滚。
- 运行中的实例仍通过既有“停止/切换”显式操作处理；不自动故障转移、不重放旧消息。
