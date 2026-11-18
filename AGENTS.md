# AGENTS.md

bot-clotho 的后续 AI/开发者入口。框架名是 bot-clotho，默认人格是汐（Alice 可显式选回）；不要把人格、兼容状态键或历史署名盲目替换成框架名。

## 先读

1. `README.md`
2. `docs/MAINTENANCE.md`（完整维护指南）
3. `docs/ARCHITECTURE.md`
4. `docs/TROUBLESHOOTING.md`
5. `docs/XI-PERSONA.md`（默认人格、旧配置兼容与回退）

## 必须遵守

- 不要提交 `data/`、`napcat/`、备份目录或任何密钥。
- 修改前先完整备份项目；`data/` 含 AI Key、OneBot 令牌和表情库。
- 服务只监听 `127.0.0.1`，所有 `/api` 请求必须保留 Bearer、Host/Origin 校验。
- 不要读取或输出 NapCat Cookie、QQ 凭证、AI Key、真实账号信息。
- 唯一例外：`qzoneComments` 模块可通过 OneBot `get_cookies(domain="user.qzone.qq.com")` 读取空间登录态；只允许在内存中使用，绝不写入 `data/`、日志、导出、release 或 Web 状态。
- 修改 `src/`、API、配置校验或 AI 请求格式后，已运行实例需在获准维护窗口重启才能加载；不得因此自行重启正式 bot-clotho。本次为人格默认值与文档改动，不启动真实账号或切正式数据根。
- 修改 `public/` 后刷新浏览器即可，不需要构建。

## 常用命令

```bash
npm test
npm run check
node --check public/app.js
npm start
```

Windows 启动顺序：先 `start-onebot.bat`，再 `start.bat`。控制台令牌在启动终端打印，每次重启都会变化。

## 当前关键事实

- 当前阶段0–8代码与约定隔离验收完成；见[阶段8](docs/STAGE-8.md)。修前唯一全量818/800通过/2失败/16旧跳过，定向修后38通过与11语法0，未重跑全量；正式账号/浏览器/部署未验证，不把子集当全量或上线证明。
- 默认人格为汐（内容权威 `personas/fallback/xi.json`，经 `src/persona/default-persona.js` 供 config 与 loader 共用）；Alice 可用 `persona.package="fallback/alice.json"` 显式选回。[persona loader](src/persona/loader.js)按fallback→包→显式覆盖生成当前轮快照，用户偏好/边界仍受来源权限限制。
- 新配置默认汐；读取 `data/config.json` 时仅当人格相关字段全部严格匹配旧 Alice 指纹才一次性迁移，任一人格字段/包/覆盖被自定义或未知旧措辞都保留。迁移只在内存生效，下次 CAS 保存才落盘；历史、记忆、关系与内部 `alice` 键不迁移。
- 产品默认模型为`deepseek-flash`，`ai.reasoningEffort`按产品配置校验；开发子代理则仅原生DeepSeek Flash `max`，不以提示词冒充路由生效。
- [chat模块](src/chat/)由Engine真实消费；`ai.contextMaxChars`默认32000、范围8000–128000，覆盖工具环。`historyMessages=0`只去消息条数上限，不代表无界输入；权限先于正文/排序/截断。
- `chat.qualityMode`默认cost，去掉额外审校和逐轮记忆judge，不禁掉合法学习。提示词/静态测试不是实际模型表现保证。
- [Store](src/store.js)历史/记忆引用与[学习仓储](src/learning/repository.js)均以SQLite为权威；主库/年库、原正文/派生材料各司其职。旧JSON仅按明确迁移路径导入/只读，不再当主写源。
- 入站先由[Ingress](src/hub/ingress.js)收集入账，再决定互动；collection不等于interaction。路由包含bot账号；合并同route+actor，不因为外发cooldown丢已采集事实。
- [gateway](src/gateway/)是唯一delivery/typing/commit路径；ExpressionPlan默认maxUnits=4（1–8），不能沿用“固定两段”。只有真实sent单位进入assistant历史；unknown/在途保真，不能盲重发或取消后伪回滚费用。HTTP finish仅服务端写出边界。
- 新消息可取消pending/生成/typing，但已开始transport必须等真实settle；当前动作槽覆盖投递和事实提交。旧 delivery/typing 入口已收拢到 `src/compat/delivery.js`、`src/compat/typing.js`（原导出不变，旧根不保留），`src/gateway/` 仍是唯一实现。
- [身份](src/identity/)显式绑定/合并不自动共享受众；[来源](src/sources/)/[名单](src/security/)与ReadGate在读和发送前复查。私聊事实不因同身份流到群；已删/撤回正文不能从原始audit复活。
- 旧[StickerLibrary](src/stickers.js)仍独立权威，新[资源服务](src/resources/)只读桥接旧库并管理新媒体。public/route/来源有效性逐单元校验；无来源旧素材不当公开授权，二进制不入队列/审计，发送时短暂hydrate。
- [ScenarioScheduler](src/hub/scenarios/scenario-scheduler.js)统一60s场景owner；回访时间本地解析、创建后固定dueAt+30分钟TTL，不循环让AI重选、不无限重试未知发送。旧状态JSON保留处不意味着旧timer仍可双跑。
- [空间Edge](src/edges/qzone.js)是发布/评论唯一协议边界；SQL013候选/显式@幂等与调用前generating/sending阶段已接线。过期旧Autonomy任务不启动补发，不把unknown重放；feed/帖子like/video仍不可用，QQ账号send_like不是帖子like。
- 新初见/群参与/晚安等主动能力默认关闭；晚安按持久sleep cycle、真实交流/明确welcome/close≥70与每周期最多3个canonical identities判断，不从说明猜当前用户授权。
- [输入媒体](src/input-media/)只在选中工作后按需付费，≤60s可信PCM WAV/≤2图；typed/ASR/OCR/转发分层。未确认弱输入不能绑定、外发或进入稳定学习，也不能经assistant转述洗白。明确typed修订在合法采集门后、batcher前及时存新revision，不删原始source。
- [生成媒体](src/media-generation/)为具体PNG image/TTS WAV，默认关闭且显式base/model/key/价格，不复用聊天key/Cookie；生成不等于sent。未知受理保费用与稳定意图claim，不用retryable=false推断没收费。真实provider/NapCat/账单未验证。
- [预算](src/hub/budget.js)/[actions](src/hub/actions.js)/作息/关系与debug均复用现有权威；abort未settle不放槽，金额未知不当0。debug是内存overlay、重启关闭、不污染正常学习，停止不撤销已发生费用/发送。
- [备份/恢复](src/storage/backup.js)复用主/年库写屏障和manifest校验；目标新目录，独立最新完整revocations先重放，治理未完成读发双关，完成后仍默认禁发。不能用UI假成功替代恢复验证。
- 阶段8已实现配置队列CAS、debug版本保护及更新、九视图和可信管理审计、生产本机聊天退役、三线30min/5+day/7+calendar month/12完整备份与临时演练。手动快照不轮转、共享引用保留；上传ID重启过期，验证不切正式根。只在临时真实manager/API及假DOM内验收，不等于正式上线。
- 本项目控制台原端口`127.0.0.1:3210`，OneBot原端口`127.0.0.1:3001`；NapCat地址/目录因安装而异，不能为核验读取真实凭据或自行启动。此控制台不是用户当前DSH GUI。
- 修改主动维护docs和Git提交、先备份；主只做必要规划/一次新增边界核对，不为风格重写可用代码。新增测试/真实联调超出已批范围先问。
- 本次已明确批准向 `https://github.com/kerzeftu/bot-clotho` 普通推送：新增贡献署名 kerzeftu，主许可 AGPL-3.0-only，保留原MIT，只有 `personas/**/*.json` 独立MIT；配置模板没有额外例外。见[许可说明](docs/LICENSING.md)与[发布指南](docs/PUBLISHING.md)。不得强推、改历史、发布运行数据或内部编排缓存；后续不同发布范围须重新确认。

## 修改后检查

- [ ] 修改前已备份，并记录本次基线。
- [ ] 只运行本次已批准的必要测试/语法检查；清楚区分批次子集、合并全量、旧skip和未验证项，不为凑清单额外加码。
- [ ] 记录真实退出码和失败；修复后没重跑全量就不声称全量通过。
- [ ] 若已另获维护/部署授权才重启实际实例并核验端口；代码/隔离交付不替代上线，也不要求自行启动正式账号。
- [ ] [拟人化清单](docs/HUMANLIKE-CHECKLIST.md)仅更新本次相关且有证据的项，不自动要求重跑全部行为验证。
- [ ] 行为/配置变化已更新[README](README.md)和相关[维护说明](docs/MAINTENANCE.md)，注明真实能力与限制。
- [ ] 没有把密钥、运行数据或内部编排缓存写入提交；发布只在本次明确批准的目标/署名/许可例外范围内，未强推、改历史或扩大发布范围。
