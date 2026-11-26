# 三方向初稿打磨记录

本批只做设计原型，不修改正式 public/ 或后端。每版一轮；所有数据合成，HTTP/HTTPS 请求在浏览器夹具中阻断，HTML 的 connect-src 为 none。

## 首轮截图和调整
- A 案卷工作台：首轮表格行距过松、标题上方留白偏大、分页位置偏低。缩小行内上下留白及顶部间距，保留 44px 控件。首图 first/A-desktop.png；末图 final/A-desktop.png。
- B 对照工作区：首轮检查面板正文过大、记录行过高、顶部空间挤占操作。正文从 21px 调为 18px，收紧面板及列表间距；仍保留列表与阅读区的不同职责。首图 first/B-desktop.png；末图 final/B-desktop.png。
- C 时间工作台：首轮侧栏底部操作超出视口、导航前导语占位偏大、时间行过松。缩小品牌/导航间距、侧栏可滚动，时间行收紧。首图 first/C-desktop.png；末图 final/C-desktop.png。
- 移动截图夹具原来未等 hash 路由结束，导致首张 A 截图高度截断；补等待当前页位可见后重截，非产品故障。末图 final/A-mobile.png、B-mobile.png、C-mobile.png。三版无整体横向溢出。

## 同范围模拟检查
check-prototypes.mjs 使用现有隔离 Node Playwright，不启动服务、不下载依赖。三版均完成：下一页、模拟失败保留第二页、详情返回原页、设置编辑/全量核对/模拟冲突/手选提交、Bridge 未就绪反馈和移动菜单。未见页面 JS 异常。结果 final/checks.json；不是后端契约或真实平台验证。

## 工具与字体限制
Python 版 polish/design_lint 缺 Playwright，lint 返回“体检跳过”，不宣称 lint 通过；使用现有 Node Playwright 截图与交互检查替代，不另行安装。已亲看首轮三版桌面和 A 移动、末轮三版桌面/移动和 A 设置。浏览器 CDP 报告标题实际字体为 SimSun，思源宋体未命中；保留本机优先与离线回退，不冒称嵌入字体。

## 当前边界
记录/设置/Bridge 为可点的代表流程，其他域仅展示入口与范围说明。分页显示已访问页位，不提供虚构总数/任意跳页。等待用户选方向后才深化其余域与产品实现。
