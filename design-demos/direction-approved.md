# 三方向选择门

当前逐页检查点（2026-12-02）：`page-interaction/index.html` 是基于所选 A 的离线逐页原型，16 类路由、19 场景，四条连续任务；最终 135 项合成检查通过、17 张截图、两轮打磨，实际字体 SimSun。状态为 **awaiting_user_design_review**，未获生产改动授权。操作覆盖与未实现提案见 `page-interaction/operation-migration.md`，变化见 `polish-log.md`。下方连续原型检查点保留为历史，不代表本轮逐页方案已经过用户认可。

状态：direction_selected。用户选定以 A 为主，后续在 A 的结构上深化；没有授权自行混入 B/C 的整套布局。

展示候选：
- A：A-案卷工作台.html；final/A-desktop.png、final/A-mobile.png。侧栏目录、全宽案卷、完整详情子页。
- B：B-对照工作区.html；final/B-desktop.png、final/B-mobile.png。顶导航、列表与阅读面板并置。
- C：C-时间工作台.html；final/C-desktop.png、final/C-mobile.png。暖深色时间记录、侧栏索引与详情子页。

首轮/末轮及调整见 polish-log.md；其他三个备选见 directions.md。
用户选择原话（2026-11-26）：“a为主”。

后续用户明确否决九域这一层逻辑，要求重构。A 仅保留侧栏、全宽列表、完整详情子页的视觉骨架；不再保留原九域导航。按 docs/CONSOLE-TASK-ARCHITECTURE.md 重构任务入口和对象归属，继续保持暖中性、思源宋体本机优先。准确总数、数字页码和任意跳页尚未选择，不据本次视觉选择推断后端分页授权。此次记录方向选择，不表示正式产品已实现。

连续原型检查点：`A-任务架构连续原型.html` 与 `check-continuous.mjs` 已完成同方向两轮以上截图打磨，最终证据在 `continuous-final/checks.json`；记录见 `polish-log.md`。三条连续路径已用离线合成状态演示，新增 API 仍只是 `docs/CONSOLE-TASK-API-CONTRACT.md` 提案。本轮交付后等待用户审核任务流程和接口增量，不自动进入正式实现。
