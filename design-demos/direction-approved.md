# 三方向选择门

状态：direction_selected。用户选定以 A 为主，后续在 A 的结构上深化；没有授权自行混入 B/C 的整套布局。

展示候选：
- A：A-案卷工作台.html；final/A-desktop.png、final/A-mobile.png。侧栏目录、全宽案卷、完整详情子页。
- B：B-对照工作区.html；final/B-desktop.png、final/B-mobile.png。顶导航、列表与阅读面板并置。
- C：C-时间工作台.html；final/C-desktop.png、final/C-mobile.png。暖深色时间记录、侧栏索引与详情子页。

首轮/末轮及调整见 polish-log.md；其他三个备选见 directions.md。
用户选择原话（2026-11-26）：“a为主”。

后续用户明确否决九域这一层逻辑，要求重构。A 仅保留侧栏、全宽列表、完整详情子页的视觉骨架；不再保留原九域导航。按 docs/CONSOLE-TASK-ARCHITECTURE.md 重构任务入口和对象归属，继续保持暖中性、思源宋体本机优先。准确总数、数字页码和任意跳页尚未选择，不据本次视觉选择推断后端分页授权。此次记录方向选择，不表示正式产品已实现。
