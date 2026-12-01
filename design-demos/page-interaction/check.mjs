import { chromium } from '/home/kerze/bot/qqbot_kerzeftu/.harness/console-ui-refresh/browser/node_modules/playwright/index.mjs';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { pathToFileURL, fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const t02 = path.resolve(here, '../../.harness/page-interaction-prototype/T02');
const round = process.env.PROTOTYPE_ROUND || 'first';
if (!['first', 'polish-1', 'polish-2'].includes(round)) throw new Error('Unsupported prototype round');
const outDir = path.join(t02, round);
const checksPath = path.join(t02, round === 'first' ? 'checks.json' : round + '-checks.json');
await mkdir(outDir, { recursive: true });

const results = {
  generatedAt: new Date().toISOString(),
  url: pathToFileURL(path.join(here, 'index.html')).href,
  viewports: { desktop: '1440x900 light', mobile: '375x812 dark' },
  checks: [],
  scenarios: [],
  screenshots: [],
  fonts: [],
  externalRequests: [],
  pageErrors: [],
  consoleErrors: [],
  storage: {},
  restoration: {},
  summary: null
};

function ok(name, passed, detail = '') {
  results.checks.push({ name, passed: !!passed, detail: String(detail || '') });
  if (!passed) console.error('FAIL: ' + name + (detail ? ' — ' + detail : ''));
  return !!passed;
}

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
page.on('pageerror', (error) => results.pageErrors.push(error.message));
page.on('console', (message) => {
  if (message.type() === 'error') results.consoleErrors.push(message.text());
});
await page.route('**/*', (route) => {
  const url = route.request().url();
  if (url.startsWith('file:') || url.startsWith('data:')) return route.continue();
  results.externalRequests.push(url);
  return route.abort();
});

async function shot(name, fullPage = true) {
  await page.screenshot({ path: path.join(outDir, name + '.png'), fullPage });
  results.screenshots.push(name + '.png');
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  ok(name + ' · 无整页横向溢出', overflow <= 1, 'overflow=' + overflow);
}

async function gotoHash(hash) {
  await page.evaluate((h) => { location.hash = h; }, hash);
  await page.waitForTimeout(90);
}

async function h1() {
  return (await page.locator('#app h1').first().textContent().catch(() => '')) || '';
}

async function bodyText() {
  return (await page.locator('#app').innerText().catch(() => '')) || '';
}

const scenarios = [
  ['#/run', '运行总览'],
  ['#/run/connections', '连接'],
  ['#/run/connections/config', '新建连接'],
  ['#/run/connections/conn-main', '主连接 · 汐'],
  ['#/run/activity', '活动'],
  ['#/run/activity/r-1041', '记录详情'],
  ['#/objects', '会话与对象'],
  ['#/objects/person/p-1', '阿岚'],
  ['#/objects/memory', '对象记忆'],
  ['#/robot', '机器人'],
  ['#/robot/persona', '人格配置'],
  ['#/robot/model', '模型配置'],
  ['#/robot/interaction', '互动配置'],
  ['#/robot/space', '空间配置'],
  ['#/robot/review', '核对变更'],
  ['#/maintenance', '维护'],
  ['#/maintenance/diagnostics', '诊断'],
  ['#/maintenance/debug', '调试'],
  ['#/maintenance/backup', '备份']
];

const baseUrl = pathToFileURL(path.join(here, 'index.html')).href;

// ---------- all route classes / scenarios (19 expanded scenarios, 16 classes) ----------
await page.goto(baseUrl);
await page.locator('#app h1').waitFor();
ok('首屏为运行总览', (await h1()) === '运行总览', await h1());
ok('四个任务根而非九域', (await page.locator('.rail nav a[data-root]').count()) === 4);
ok('标题只使用 bot-clotho', (await page.title()).includes('bot-clotho'), await page.title());
await page.locator('[data-action="pause-ask"]').click();
await page.locator('[data-action="pause-cancel"]').click();
ok('暂停取消不改变状态', (await page.locator('#pause-status').innerText()).includes('互动未暂停'));
await page.locator('[data-action="pause-ask"]').click();
await page.locator('[data-action="pause-confirm"]').click();
ok('明确确认后暂停互动', (await page.locator('#pause-status').innerText()).includes('已暂停互动'));
await page.locator('[data-action="pause-ask"]').click();
await page.locator('[data-action="pause-confirm"]').click();
ok('明确确认后恢复互动', (await page.locator('#pause-status').innerText()).includes('互动未暂停'));
await shot('00-run-desktop');

for (const [hash, expectedTitle] of scenarios) {
  await gotoHash(hash);
  const title = await h1();
  const state = await page.evaluate(() => ({
    page: document.getElementById('app').dataset.page,
    h1: document.querySelector('#app h1') ? document.querySelector('#app h1').textContent : '',
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    external: 0
  }));
  const passed = title === expectedTitle && !!state.page && state.overflow <= 1;
  results.scenarios.push({ hash, expectedTitle, actualTitle: title, page: state.page, overflow: state.overflow, passed });
  ok('场景可达 ' + hash + ' · ' + expectedTitle, passed, 'actual=' + title + ' page=' + state.page + ' overflow=' + state.overflow);
}

// ---------- flow 1: connection save != start != ready ----------
try {
  await page.goto(baseUrl + '#/run/connections/config');
  await page.locator('#app h1').waitFor();
  await page.locator('[data-form-field="name"]').fill('离线合成连接');
  await page.locator('[data-form-field="botId"]').fill('10002');
  await page.locator('[data-form-field="account"]').fill('10002');
  await page.locator('[data-form-field="wsUrl"]').fill('ws://127.0.0.1:3001');
  await page.locator('[data-form-field="note"]').fill('连续任务 1 · 仅原型内存');
  await page.locator('[data-action="review-connection"]').click();
  await page.waitForTimeout(60);
  ok('流程1 · 核对后显示“未保存”', (await bodyText()).includes('未保存'));
  ok('流程1 · 核对后才可保存', await page.locator('#save-connection').isEnabled());
  await page.locator('#save-connection').click();
  await page.waitForFunction(() => location.hash === '#/run/connections/conn-new');
  await page.waitForTimeout(100);
  const savedText = await bodyText();
  ok('流程1 · 保存后进入详情', (await h1()) === '离线合成连接', await h1());
  ok('流程1 · 保存不等于启动（默认停用）', savedText.includes('默认停用') && savedText.includes('未运行'), savedText.slice(0, 120));
  ok('流程1 · 保存后出现显式启用', await page.locator('[data-action="enable-connection"]').count() === 1);
  await page.locator('[data-action="enable-connection"]').click();
  await page.waitForTimeout(80);
  const enabledText = await bodyText();
  ok('流程1 · 启用不等于启动', enabledText.includes('已启用') && enabledText.includes('未运行'));
  await page.locator('[data-action="start-connection"]').click();
  await page.waitForTimeout(120);
  ok('流程1 · 启动中显示就绪检查', (await bodyText()).includes('就绪检查进行中'));
  await page.waitForTimeout(800);
  const notReadyText = await bodyText();
  ok('流程1 · 未就绪明确失败', notReadyText.includes('未就绪 · 不能启动'), notReadyText.slice(0, 160));
  ok('流程1 · 未就绪不显示运行成功', !notReadyText.includes('运行中（合成）'));
  await shot('01-connection-not-ready-desktop');
  await page.locator('[data-action="simulate-ready"]').click();
  await page.waitForTimeout(80);
  ok('流程1 · 就绪后仍未启动', (await bodyText()).includes('已就绪 · 仍未启动'));
  await page.locator('[data-action="start-connection"]').click();
  await page.waitForTimeout(100);
  ok('流程1 · 就绪后显式启动才运行', (await bodyText()).includes('运行中（合成）'));
  const flow1 = await page.locator('[data-flow="connection"]').innerText();
  ok('流程1 · 连续任务 5 步完成', flow1.includes('5 / 5'), flow1.replace(/\n/g, ' | '));
  await shot('02-connection-running-desktop');
} catch (error) {
  ok('流程1 · 执行无异常', false, error.message);
}

// ---------- flow 2: object scope, activity paging failure, return focus, scoped memory ----------
try {
  await page.goto(baseUrl + '#/objects/person/p-1');
  await page.locator('#app h1').waitFor();
  await page.locator('[data-action="scope-open-activity"]').first().click();
  await page.waitForFunction(() => location.hash === '#/run/activity');
  await page.waitForTimeout(100);
  ok('流程2 · 对象范围进入活动', (await bodyText()).includes('阿岚') && (await bodyText()).includes('不是身份范围'), (await bodyText()).slice(0, 140));
  await page.locator('[data-action="activity-next"]').click();
  await page.waitForTimeout(80);
  ok('流程2 · 已到第 2 页', (await bodyText()).includes('第 2 页'), await page.locator('[data-testid="activity-page"]').innerText());
  await page.evaluate(() => window.scrollTo(0, 260));
  await page.locator('[data-action="activity-next"]').click();
  await page.waitForTimeout(80);
  ok('流程2 · 下一页失败提示', await page.locator('[data-testid="activity-failure"]').count() === 1);
  ok('流程2 · 失败时页码不推进', (await page.locator('[data-testid="activity-page"]').innerText()).includes('第 2 页'));
  await shot('03-activity-failure-desktop');
  await page.locator('[data-action="retry-activity-next"]').click();
  await page.waitForTimeout(80);
  ok('流程2 · 重试后第 3 页', (await page.locator('[data-testid="activity-page"]').innerText()).includes('第 3 页'));
  const recordLink = page.locator('[data-record-link]').first();
  const recordId = await recordLink.getAttribute('data-record-link');
  await recordLink.click();
  await page.waitForTimeout(100);
  ok('流程2 · 打开记录详情', (await bodyText()).includes('合成活动记录'));
  await page.locator('[data-action="back-activity"]').first().click();
  await page.waitForTimeout(180);
  ok('流程2 · 返回活动列表', (await h1()) === '活动', await h1());
  ok('流程2 · 返回仍在第 3 页', (await page.locator('[data-testid="activity-page"]').innerText()).includes('第 3 页'));
  await page.waitForTimeout(120);
  const focus = await page.evaluate(() => ({ tag: document.activeElement && document.activeElement.tagName, link: document.activeElement && document.activeElement.getAttribute('data-record-link') }));
  results.restoration.activity = { recordId, focus, scrollY: await page.evaluate(() => window.scrollY) };
  ok('流程2 · 返回焦点落在原记录', focus.link === recordId, JSON.stringify(focus));
  ok('流程2 · 返回恢复滚动位置', results.restoration.activity.scrollY >= 200, 'scrollY=' + results.restoration.activity.scrollY);

  await gotoHash('#/objects/memory');
  ok('流程2 · 记忆仅当前对象范围', (await bodyText()).includes('范围仅 阿岚'), (await bodyText()).slice(0, 200));
  const unique = '合成记忆：偏好离线原型与范围隔离';
  await page.locator('#memory-content').fill(unique);
  await page.locator('#memory-type').selectOption({ index: 1 });
  await page.locator('[data-action="memory-add"]').click();
  await page.waitForTimeout(100);
  ok('流程2 · 当前范围新增记忆', (await bodyText()).includes(unique));
  const row = page.locator('.row').filter({ hasText: unique }).first();
  await row.locator('[data-action="memory-delete-ask"]').click();
  await page.locator('[data-action="memory-delete-confirm"]').click();
  await page.waitForTimeout(80);
  ok('流程2 · 删除仅当前范围记忆', !(await bodyText()).includes(unique));
  await page.locator('[data-action="memory-clear-ask"]').click();
  await page.locator('[data-action="memory-clear-confirm"]').click();
  await page.waitForTimeout(100);
  ok('流程2 · 清空当前范围记忆', (await bodyText()).includes('当前对象范围还没有记忆'));
  await shot('04-memory-cleared-desktop');
  await gotoHash('#/objects/person/p-2');
  await page.locator('[data-action="scope-open-activity"]').first().click();
  await page.waitForTimeout(100);
  await gotoHash('#/objects/memory');
  ok('流程2 · 清空不波及其他对象', (await bodyText()).includes('小满') && (await page.locator('.row').count()) >= 1);
  const flow2 = await page.locator('[data-flow="scope"]').innerText();
  ok('流程2 · 连续任务 5 步完成', flow2.includes('5 / 5'), flow2.replace(/\n/g, ' | '));
} catch (error) {
  ok('流程2 · 执行无异常', false, error.message);
}

// ---------- flow 3: four-purpose draft, 409, per-field resolution, secret intent ----------
try {
  await page.goto(baseUrl + '#/robot/persona');
  await page.locator('#app h1').waitFor();
  await page.locator('[data-draft-key="personaName"]').fill('汐 · 离线草稿');
  await page.locator('[data-draft-key="tone"]').selectOption('克制·简短');
  await gotoHash('#/robot/model');
  await page.locator('[data-draft-key="provider"]').selectOption('local');
  await page.locator('[data-draft-key="model"]').selectOption('deepseek-chat');
  await page.locator('[data-draft-key="reasoningEffort"]').selectOption('max');
  await page.locator('[data-secret-mode="new"]').check();
  await page.waitForTimeout(80);
  const secret = 'synthetic-secret-1234';
  await page.locator('[data-secret-value]').fill(secret);
  await gotoHash('#/robot/interaction');
  await page.locator('[data-draft-key="replyLength"]').fill('480');
  await page.locator('[data-draft-key="proactive"]').check();
  await page.locator('[data-draft-key="quietHours"]').fill('22:00–07:00');
  await gotoHash('#/robot/space');
  await page.locator('[data-draft-key="qzoneEnabled"]').check();
  await page.locator('[data-draft-key="publishDefault"]').selectOption('仅草稿');
  await page.locator('[data-draft-key="commentPolicy"]').selectOption('可信来源自动回复');
  await gotoHash('#/robot/review');
  const reviewText = await bodyText();
  ok('流程3 · 四用途跨页草稿保留', reviewText.includes('共 ') && reviewText.includes('项；草稿跨页保留'), reviewText.slice(0, 160));
  const flow3a = await page.locator('[data-flow="config"]').textContent();
  ok('流程3 · 四用途各改一处', flow3a.includes('✓ 四个用途至少各改一处'), flow3a.replace(/\n/g, ' | '));
  await page.locator('#robot-save').click();
  await page.waitForTimeout(100);
  ok('流程3 · 保存触发 409', await page.locator('[data-testid="robot-conflict"]').count() === 1);
  const conflictText = await page.locator('[data-testid="robot-conflict"]').innerText();
  ok('流程3 · 冲突逐字段显示 mine/server', conflictText.includes('我的草稿') && conflictText.includes('最新服务端') && conflictText.includes('选择'));
  ok('流程3 · 服务端秘密不回显', !conflictText.includes(secret));
  await shot('05-robot-409-desktop');
  const keys = await page.locator('[data-conflict-key]').evaluateAll((els) => Array.from(new Set(els.map((el) => el.getAttribute('data-conflict-key')))));
  for (const key of keys) {
    if (key === 'aiApiKey') await page.locator('[data-conflict-key="aiApiKey"][value="new"]').check();
    else await page.locator('[data-conflict-key="' + key + '"][value="mine"]').check();
  }
  await page.waitForTimeout(100);
  ok('流程3 · 全部字段选择后可写入', await page.locator('#resolve-conflict').isEnabled());
  await page.locator('#resolve-conflict').click();
  await page.waitForTimeout(120);
  const saved = await page.locator('[data-testid="robot-saved"]').innerText();
  ok('流程3 · 写入后保留服务端无关更新', saved.includes('保留了服务端无关更新') && saved.includes('版本签名'), saved.replace(/\n/g, ' | '));
  ok('流程3 · 保存提示不等于生效', saved.includes('保存不等于生效'));
  const storage = await page.evaluate(() => ({
    local: Object.keys(localStorage), session: Object.keys(sessionStorage),
    leaked: document.body.innerText.includes('synthetic-secret-1234') || location.href.includes('synthetic-secret-1234')
  }));
  results.storage = storage;
  ok('流程3 · 秘密不进入本地存储', storage.local.length === 0 && storage.session.length === 0, JSON.stringify(storage));
  ok('流程3 · 秘密不回显/不进 URL', !storage.leaked);
  const flow3b = await page.locator('[data-flow="config"]').innerText();
  ok('流程3 · 连续任务 5 步完成', flow3b.includes('5 / 5'), flow3b.replace(/\n/g, ' | '));
  await shot('06-robot-saved-desktop');
} catch (error) {
  ok('流程3 · 执行无异常', false, error.message);
}

// ---------- flow 4: debug conflict and backup upload validation ----------
try {
  await page.goto(baseUrl + '#/maintenance/debug');
  await page.locator('#app h1').waitFor();
  await page.locator('[data-debug-confirm]').check();
  await page.locator('#debug-start').click();
  await page.waitForTimeout(80);
  ok('流程4 · 显式确认后启动调试', (await bodyText()).includes('调试覆盖层已开启'));
  await page.locator('[data-action="debug-update"]').click();
  await page.waitForTimeout(80);
  ok('流程4 · 调试版本冲突不覆盖', await page.locator('[data-testid="debug-conflict"]').count() === 1);
  const conflict = await page.locator('[data-testid="debug-conflict"]').innerText();
  ok('流程4 · 冲突显示服务端 v4', conflict.includes('v4'));
  await shot('07-debug-conflict-desktop');
  await page.locator('[data-action="debug-refresh"]').click();
  await page.waitForTimeout(80);
  ok('流程4 · 刷新后需重新确认', await page.locator('#debug-apply').count() === 1);
  await page.locator('[data-debug-confirm]').check();
  await page.locator('#debug-apply').click();
  await page.waitForTimeout(100);
  ok('流程4 · 重新确认后应用 v5', (await bodyText()).includes('v5'));
  await page.locator('[data-action="debug-stop-ask"]').click();
  await page.locator('[data-action="debug-stop-confirm"]').click();
  await page.waitForTimeout(100);
  ok('流程4 · 调试停止', (await page.locator('#flash').innerText()).includes('已停止'), await page.locator('#flash').innerText());
  const flow4a = await page.locator('[data-flow="debug"]').innerText();
  ok('流程4 · 调试步骤完成', flow4a.includes('4 / 5'), flow4a.replace(/\n/g, ' | '));

  await gotoHash('#/maintenance/backup');
  await page.locator('[data-action="backup-create"]').click();
  await page.waitForTimeout(80);
  ok('流程4 · 创建受理显示 202', (await bodyText()).includes('已受理（202）'));
  await page.locator('[data-action="backup-finish"]').click();
  await page.waitForTimeout(80);
  ok('流程4 · 模拟完成创建', (await bodyText()).includes('已创建'));
  await page.locator('[data-action="backup-validate"]').last().click();
  await page.waitForTimeout(80);
  ok('流程4 · 校验不等于恢复', (await bodyText()).includes('已校验（≠恢复）'));
  await page.locator('[data-action="backup-upload-demo"]').click();
  await page.locator('[data-action="backup-upload"]').click();
  await page.waitForTimeout(80);
  ok('流程4 · 上传受理不等于校验', (await bodyText()).includes('上传已受理（202）'));
  await page.locator('[data-action="backup-upload-validate"]').click();
  await page.waitForTimeout(80);
  const failedText = await bodyText();
  ok('流程4 · manifest 校验失败', failedText.includes('manifest 校验失败'));
  ok('流程4 · 失败保留文件与目标目录', failedText.includes('空间备份-合成.zip') && failedText.includes('上传备份校验失败'));
  ok('流程4 · 失败不执行恢复', failedText.includes('没有恢复，没有切换正式数据根') || failedText.includes('没有执行恢复'));
  await shot('08-backup-upload-failed-desktop');
  await gotoHash('#/maintenance/debug');
  const flow4b = await page.locator('[data-flow="debug"]').innerText();
  ok('流程4 · 连续任务 5 步完成', flow4b.includes('5 / 5'), flow4b.replace(/\n/g, ' | '));
} catch (error) {
  ok('流程4 · 执行无异常', false, error.message);
}

// ---------- low-frequency panels: sticker upload/edit/delete, qzone, extensions, diagnostics ----------
try {
  await page.goto(baseUrl + '#/maintenance');
  await page.locator('#app h1').waitFor();
  await page.locator('#sticker-panel details summary').click();
  await page.locator('[data-sticker-file]').setInputFiles({ name: '合成-素材.png', mimeType: 'image/png', buffer: Buffer.from('synthetic-image') });
  await page.locator('[data-sticker-upload="summary"]').fill('离线测试表情');
  await page.locator('[data-sticker-upload="tags"]').fill('测试, 离线');
  await page.locator('[data-action="sticker-upload"]').click();
  await page.waitForTimeout(100);
  ok('低频 · 素材上传只入合成库', (await bodyText()).includes('离线测试表情'));
  const card = page.locator('.sticker').filter({ hasText: '离线测试表情' }).first();
  await card.locator('[data-action="sticker-edit-ask"]').click();
  await page.locator('[data-sticker-edit-tags]').fill('测试, 已编辑');
  await page.locator('[data-action="sticker-edit-save"]').click();
  await page.waitForTimeout(80);
  const editedCard = page.locator('.sticker').filter({ hasText: '离线测试表情' }).first();
  ok('低频 · 素材编辑标签', (await editedCard.innerText()).includes('已编辑'), await editedCard.innerText());
  const card2 = page.locator('.sticker').filter({ hasText: '离线测试表情' }).first();
  await card2.locator('[data-action="sticker-delete-ask"]').click();
  await card2.locator('[data-action="sticker-delete-confirm"]').click();
  await page.waitForTimeout(80);
  ok('低频 · 素材删除', !(await bodyText()).includes('离线测试表情'));

  await page.locator('[data-action="qzone-login"]').click();
  await page.waitForTimeout(60);
  ok('低频 · 空间合成登录', (await bodyText()).includes('合成登录态已建立'));
  await page.locator('[data-qzone-text]').fill('这是一条离线合成空间动态');
  await page.locator('[data-qzone-right][value="4"]').check();
  await page.locator('[data-action="qzone-publish"]').click();
  await page.waitForTimeout(80);
  ok('低频 · 空间发布结果未知不假成功', (await bodyText()).includes('结果未知（合成）'));
  await page.locator('[data-action="qzone-poll"]').click();
  await page.waitForTimeout(750);
  ok('低频 · 空间审核轮询为合成', (await bodyText()).includes('审核通过 · 合成'));
  await page.locator('[data-action="qzone-check-comments"]').click();
  await page.waitForTimeout(60);
  ok('低频 · 评论读取不可用不假装', (await bodyText()).includes('不可用（未连接空间）'));

  const extension = page.locator('[data-extension="proactive"]').first();
  await page.locator('[data-action="extension-enable-ask"][data-extension="proactive"]').click();
  await page.locator('[data-action="extension-enable-confirm"][data-extension="proactive"]').click();
  await page.waitForTimeout(80);
  ok('低频 · 扩展启用为不可执行提案', (await bodyText()).includes('没有真实写接口'));
  await shot('09-maintenance-dark-desktop');

  await gotoHash('#/maintenance/diagnostics');
  await page.locator('[data-action="diagnostics-reconnect"]').first().click();
  await page.waitForTimeout(750);
  ok('诊断 · 重连完成不重放 unknown', (await bodyText()).includes('未重放 unknown'));
  await page.locator('#allow-entry').fill('user:10002');
  await page.locator('[data-action="list-add"][data-list-kind="allow"]').click();
  await page.waitForTimeout(80);
  ok('诊断 · 允许名单合成新增', (await bodyText()).includes('user:10002'));
  await page.locator('[data-action="list-add"][data-list-kind="deny"]').click();
  await page.waitForTimeout(60);
  ok('诊断 · 名单格式校验', (await bodyText()).includes('格式必须是 user:数字 或 group:数字'));
} catch (error) {
  ok('低频面板 · 执行无异常', false, error.message);
}

// ---------- mobile dark + drawer + all routes overflow ----------
try {
  await page.goto(baseUrl + '#/run');
  await page.locator('#app h1').waitFor();
  await page.setViewportSize({ width: 375, height: 812 });
  await page.locator('#theme').click();
  await page.waitForTimeout(80);
  ok('移动 · 深色主题生效', (await page.evaluate(() => document.documentElement.dataset.theme)) === 'dark');
  await page.locator('#menu').click();
  await page.waitForTimeout(80);
  await page.locator('#drawer a[href="#/objects"]').click();
  await page.waitForTimeout(120);
  ok('移动 · 抽屉导航后关闭', !(await page.locator('#drawer').evaluate((el) => el.open)));
  ok('移动 · 到达会话与对象', (await h1()) === '会话与对象');
  await shot('10-objects-mobile-dark');
  for (const [hash, expectedTitle] of scenarios) {
    await gotoHash(hash);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    const title = await h1();
    ok('移动场景无横向溢出 ' + hash, overflow <= 1 && title === expectedTitle, 'overflow=' + overflow + ' title=' + title);
  }
  await gotoHash('#/run');
  await shot('11-run-mobile-dark');
  await gotoHash('#/maintenance');
  await shot('12-maintenance-mobile-dark');
} catch (error) {
  ok('移动 · 执行无异常', false, error.message);
}

// ---------- CDP actual fonts ----------
try {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(baseUrl + '#/run');
  await page.locator('#app h1').waitFor();
  const session = await page.context().newCDPSession(page);
  await session.send('DOM.enable');
  await session.send('CSS.enable');
  const { root } = await session.send('DOM.getDocument');
  for (const selector of ['h1', '.lede', 'body']) {
    const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    const platform = await session.send('CSS.getPlatformFontsForNode', { nodeId });
    const computed = await page.locator(selector).first().evaluate((el) => getComputedStyle(el).fontFamily);
    results.fonts.push({ selector, computed, fonts: platform.fonts.map((f) => ({ family: f.familyName, glyphs: f.glyphCount })) });
  }
  const families = results.fonts.flatMap((f) => f.fonts.map((x) => x.family));
  ok('字体 · CDP 取得实际字体', families.length > 0, JSON.stringify(results.fonts));
  ok('字体 · 字体栈优先思源宋体本机', results.fonts.every((f) => f.computed.includes('Source Han Serif SC')), JSON.stringify(results.fonts.map((f) => f.computed)));
  const actualSerif = families.some((f) => /Serif|Song|SimSun|Noto Serif|Source Han Serif/i.test(f));
  ok('字体 · 实际渲染为衬线字体', actualSerif, JSON.stringify(families));
} catch (error) {
  ok('字体 · CDP 检查无异常', false, error.message);
}

ok('无页面 JS 错误', results.pageErrors.length === 0, JSON.stringify(results.pageErrors));
ok('无外部网络请求', results.externalRequests.length === 0, JSON.stringify(results.externalRequests));
ok('无控制台 error', results.consoleErrors.length === 0, JSON.stringify(results.consoleErrors));

// mobile screenshots for key pages while dark
try {
  await page.setViewportSize({ width: 375, height: 812 });
  for (const [hash, name] of [['#/run/connections/config', '13-connection-mobile-dark'], ['#/run/activity', '14-activity-mobile-dark'], ['#/robot/review', '15-robot-review-mobile-dark'], ['#/maintenance/backup', '16-backup-mobile-dark']]) {
    await gotoHash(hash);
    await shot(name);
  }
} catch (error) {
  ok('移动截图 · 无异常', false, error.message);
}

results.summary = {
  checks: results.checks.length,
  failed: results.checks.filter((c) => !c.passed).length,
  scenarios: results.scenarios.length,
  scenarioFailures: results.scenarios.filter((s) => !s.passed).length,
  screenshots: results.screenshots.length,
  externalRequests: results.externalRequests.length,
  pageErrors: results.pageErrors.length
};
await writeFile(checksPath, JSON.stringify(results, null, 2));
await browser.close();
console.log(JSON.stringify(results.summary, null, 2));
console.log('checks: ' + checksPath);
if (results.summary.failed || results.summary.scenarioFailures) process.exitCode = 1;
