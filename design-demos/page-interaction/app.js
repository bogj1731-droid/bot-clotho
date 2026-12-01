(function () {
  'use strict';

  var app = document.getElementById('app');
  var flashHost = document.getElementById('flash');
  var drawer = document.getElementById('drawer');

  function esc(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
    });
  }
  function clone(value) { return JSON.parse(JSON.stringify(value)); }
  function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
  function nowLabel() {
    var d = new Date();
    function p(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  function todayIso() { return nowLabel().slice(0, 10); }
  function boolLabel(v) { return v ? '开启' : '关闭'; }
  function arrayOf(v) { return Array.isArray(v) ? v : []; }

  var EMPTY_FILTERS = function () { return { q: '', channel: 'all', from: '', to: '' }; };

  var OBJECTS = [
    { id: 'p-1', kind: 'person', name: '阿岚', handle: '合成账号 10001', identity: 'id-01', contexts: ['私聊 · 合成账号 10001', '群 1024 · 夜航群'], firstSeen: '2026-10-02', note: '偏好慢回复；边界：不替用户做承诺。' },
    { id: 'p-2', kind: 'person', name: '小满', handle: '合成账号 10002', identity: 'id-02', contexts: ['群 1024 · 夜航群', '群 2048 · 技术讨论'], firstSeen: '2026-10-18', note: '新成员；只在群内互动。' },
    { id: 'p-3', kind: 'person', name: '远山', handle: '合成账号 10003', identity: 'id-03', contexts: ['私聊 · 合成账号 10003'], firstSeen: '2026-11-04', note: '低频私聊；音乐分享。' },
    { id: 'p-4', kind: 'person', name: '未央', handle: '合成账号 10004', identity: 'id-04', contexts: ['私聊 · 合成账号 10004'], firstSeen: '2026-11-21', note: '尚未建立稳定称呼。' },
    { id: 'g-1', kind: 'group', name: '夜航群', handle: '合成群 1024', identity: 'gid-1024', contexts: ['群聊 · 合成群 1024', '群公告 · 合成'], firstSeen: '2026-09-12', note: '群规：晚间 23:00 后安静。' },
    { id: 'g-2', kind: 'group', name: '技术讨论群', handle: '合成群 2048', identity: 'gid-2048', contexts: ['群聊 · 合成群 2048'], firstSeen: '2026-10-25', note: '仅回答被 @ 的问题。' }
  ];

  var ACTIVITY_RECORDS = [
    { id: 'r-1042', objectId: 'p-1', channel: '私聊', time: '2026-12-01 22:14', status: '已归档', summary: '今天先聊到这里，晚安', body: '用户说今天先聊到这里，并明确说明明早不用主动问候。已按边界停止主动消息。', actor: '阿岚', note: '来源：合成私聊会话；未发生实际发送。' },
    { id: 'r-1041', objectId: 'g-1', channel: '群聊', time: '2026-12-01 21:58', status: '待处理', summary: '@汐 明晚的提醒别忘了', body: '群里有人 @ 机器人，希望在明晚 20:00 提醒一次。当前仅记录，未创建定时任务。', actor: '小满', note: '合成群聊记录；提醒需要用户再次确认。' },
    { id: 'r-1040', objectId: 'p-1', channel: '私聊', time: '2026-12-01 20:31', status: '已回复', summary: '那本书我看到第三章了', body: '用户分享阅读进度。这是一条普通的闲聊记录，不含需要执行的操作。', actor: '阿岚', note: '合成私聊会话。' },
    { id: 'r-1039', objectId: 'p-1', channel: '私聊', time: '2026-11-30 23:10', status: '已归档', summary: '临时改了周末安排', body: '用户说周末安排临时改变，先不要按旧计划提醒。记录只做事实保存，不自动修改场景。', actor: '阿岚', note: '合成私聊会话。' },
    { id: 'r-1038', objectId: 'p-2', channel: '群聊', time: '2026-11-30 19:42', status: '已回复', summary: '新成员报到', body: '新成员在群里报到，机器人按群规做了简短欢迎。', actor: '小满', note: '合成群聊记录。' },
    { id: 'r-1037', objectId: 'p-1', channel: '私聊', time: '2026-11-30 08:05', status: '已归档', summary: '早上好，今天降温', body: '用户提到降温。没有请求主动提醒，因此只保留记录。', actor: '阿岚', note: '合成私聊会话。' },
    { id: 'r-1036', objectId: 'g-1', channel: '群聊', time: '2026-11-29 22:20', status: '待处理', summary: '周末语音房投票', body: '群内发起投票。机器人未被授权代投，也未发言。', actor: '远山', note: '合成群聊记录。' },
    { id: 'r-1035', objectId: 'p-1', channel: '私聊', time: '2026-11-29 18:12', status: '已归档', summary: '上次说的边界再确认一下', body: '用户再次确认不希望在情绪低落时被追问原因。边界已记录，来源为本人明确表达。', actor: '阿岚', note: '合成私聊会话；边界只在该对象范围内生效。' },
    { id: 'r-1034', objectId: 'p-1', channel: '私聊', time: '2026-11-28 09:47', status: '已归档', summary: '换个称呼可以吗', body: '用户希望换一个称呼。记录为待确认偏好，未直接影响其他对象。', actor: '阿岚', note: '合成私聊会话。' },
    { id: 'r-1033', objectId: 'p-3', channel: '私聊', time: '2026-11-27 21:05', status: '已回复', summary: '分享一首歌', body: '用户分享了一首歌的链接。这里只保留文字记录，不嵌入外部资源。', actor: '远山', note: '合成私聊会话。' },
    { id: 'r-1032', objectId: 'p-1', channel: '私聊', time: '2026-11-27 07:31', status: '已归档', summary: '提醒吃药', body: '用户提到需要提醒吃药。记录存在，但没有创建任何真实定时任务。', actor: '阿岚', note: '合成私聊会话。' },
    { id: 'r-1031', objectId: 'g-1', channel: '群聊', time: '2026-11-26 20:15', status: '已归档', summary: '群规更新', body: '群规更新：23:00 后保持安静。机器人只保存规则文本。', actor: '群管理', note: '合成群聊记录。' }
  ];

  var ROUTE_CATALOG = [
    { key: 'run', cls: '运行总览', name: '运行', hash: '#/run', page: 'run' },
    { key: 'connections', cls: '连接列表', name: '连接', hash: '#/run/connections', page: 'run-connections' },
    { key: 'connection-config', cls: '连接配置', name: '新建连接', hash: '#/run/connections/config', page: 'run-connection-config' },
    { key: 'connection-detail', cls: '连接详情', name: '连接详情', hash: '#/run/connections/conn-main', page: 'run-connection-detail' },
    { key: 'activity', cls: '活动账本', name: '活动', hash: '#/run/activity', page: 'run-activity' },
    { key: 'activity-detail', cls: '活动详情', name: '记录详情', hash: '#/run/activity/r-1042', page: 'run-activity-detail' },
    { key: 'objects', cls: '对象目录', name: '会话与对象', hash: '#/objects', page: 'objects' },
    { key: 'object-detail', cls: '对象详情', name: '对象详情', hash: '#/objects/person/p-1', page: 'object-detail' },
    { key: 'memory', cls: '对象记忆', name: '记忆', hash: '#/objects/memory', page: 'objects-memory' },
    { key: 'robot', cls: '机器人目录', name: '机器人', hash: '#/robot', page: 'robot' },
    { key: 'robot-persona', cls: '机器人编辑器 · 人格', name: '人格', hash: '#/robot/persona', page: 'robot-editor' },
    { key: 'robot-model', cls: '机器人编辑器 · 模型', name: '模型', hash: '#/robot/model', page: 'robot-editor' },
    { key: 'robot-interaction', cls: '机器人编辑器 · 互动', name: '互动', hash: '#/robot/interaction', page: 'robot-editor' },
    { key: 'robot-space', cls: '机器人编辑器 · 空间', name: '空间', hash: '#/robot/space', page: 'robot-editor' },
    { key: 'robot-review', cls: '机器人变更核对', name: '核对变更', hash: '#/robot/review', page: 'robot-review' },
    { key: 'maintenance', cls: '维护目录', name: '维护', hash: '#/maintenance', page: 'maintenance' },
    { key: 'diagnostics', cls: '诊断', name: '诊断', hash: '#/maintenance/diagnostics', page: 'maintenance-diagnostics' },
    { key: 'debug', cls: '调试', name: '调试', hash: '#/maintenance/debug', page: 'maintenance-debug' },
    { key: 'backup', cls: '备份', name: '备份', hash: '#/maintenance/backup', page: 'maintenance-backup' }
  ];

  var PURPOSE_DEFS = {
    persona: [
      { key: 'personaName', label: '人格名称', type: 'text', required: true },
      { key: 'tone', label: '表达基调', type: 'select', options: [['温和·直接', '温和·直接'], ['克制·简短', '克制·简短'], ['轻松·俏皮', '轻松·俏皮']] },
      { key: 'boundaries', label: '边界说明', type: 'textarea' },
      { key: 'welcome', label: '启用首次问候', type: 'checkbox', hint: '关闭时不会主动发起第一次问候。' }
    ],
    model: [
      { key: 'provider', label: '服务商', type: 'select', options: [['deepseek', 'DeepSeek'], ['local', '本机兼容端点']] },
      { key: 'model', label: '模型', type: 'select', options: [['deepseek-flash', 'deepseek-flash'], ['deepseek-chat', 'deepseek-chat']] },
      { key: 'reasoningEffort', label: '思考强度', type: 'select', options: [['low', '低'], ['medium', '中'], ['high', '高'], ['max', '最高']] }
    ],
    interaction: [
      { key: 'replyLength', label: '回复长度上限（字）', type: 'number', min: 80, max: 800 },
      { key: 'proactive', label: '允许主动问候', type: 'checkbox' },
      { key: 'quietHours', label: '安静时段', type: 'text' },
      { key: 'groupPolicy', label: '群内参与策略', type: 'select', options: [['仅白名单', '仅白名单'], ['仅被 @', '仅被 @'], ['全部群', '全部群']] }
    ],
    space: [
      { key: 'qzoneEnabled', label: '允许发布空间内容', type: 'checkbox' },
      { key: 'publishDefault', label: '发布默认动作', type: 'select', options: [['仅评论', '仅评论'], ['评论并同步草稿', '评论并同步草稿'], ['仅草稿', '仅草稿']] },
      { key: 'commentPolicy', label: '评论处理', type: 'select', options: [['人工确认', '人工确认'], ['可信来源自动回复', '可信来源自动回复']] }
    ]
  };
  var PURPOSE_ORDER = ['persona', 'model', 'interaction', 'space'];
  var PURPOSE_LABELS = { persona: '人格', model: '模型', interaction: '互动', space: '空间' };
  var FIELD_LABELS = {};
  PURPOSE_ORDER.forEach(function (p) {
    PURPOSE_DEFS[p].forEach(function (f) { FIELD_LABELS[f.key] = f.label; });
  });
  FIELD_LABELS.aiApiKey = 'AI 密钥';
  FIELD_LABELS.signature = '版本签名';

  var ROBOT_BASELINE = {
    personaName: '汐',
    tone: '温和·直接',
    boundaries: '不替用户做承诺；不把私聊内容带到群聊；不确定时先问。',
    welcome: true,
    provider: 'deepseek',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
    replyLength: 320,
    proactive: false,
    quietHours: '23:00–07:00',
    groupPolicy: '仅白名单',
    qzoneEnabled: false,
    publishDefault: '仅评论',
    commentPolicy: '人工确认',
    signature: '默认配置 · 合成'
  };

  var state = {
    theme: 'light',
    paused: false,
    pauseConfirm: false,
    route: null,
    flash: null,
    pendingFlash: null,
    pendingFocus: null,
    justInitialised: true,
    connections: [
      { id: 'conn-main', name: '主连接 · 汐', botId: '10001', account: '10001', wsUrl: 'ws://127.0.0.1:3001', enabled: true, status: 'running', lastSeen: '今天 00:41', note: '本机 OneBot · 合成', switchNote: '' },
      { id: 'conn-alt', name: '备用连接 · 工作台', botId: '10002', account: '10002', wsUrl: 'ws://127.0.0.1:3101', enabled: false, status: 'disabled', lastSeen: '昨天 18:20', note: '跨机备用 · 合成', switchNote: '' }
    ],
    connNew: null,
    connectionDraft: { name: '', botId: '', account: '', wsUrl: 'ws://127.0.0.1:3001', enabled: false, note: '' },
    connectionReview: null,
    connectionErrors: [],
    connConfirm: null,
    connSwitch: false,
    connSwitchAccount: '',
    connFlow: { startRequested: false, checked: false, ready: false },
    scope: { objectId: null, kind: null, name: null },
    scopeFlow: { page2: false, failureSeen: false, detailOpened: false, returned: false, memoryChanged: false },
    activity: {
      page: 1, applied: EMPTY_FILTERS(), draft: EMPTY_FILTERS(), failure: false, failureSeen: false,
      retryUsed: false, exportOpen: false, returnFocus: null, backNotice: false, focusRecord: null
    },
    objectFilters: { applied: { q: '', kind: 'all' }, draft: { q: '', kind: 'all' } },
    memories: {
      'p-1': [
        { id: 'mem-1', type: '偏好', content: '喜欢慢一点的回复，避免连续追问。', updated: '2026-11-29' },
        { id: 'mem-2', type: '边界', content: '不希望在情绪低落时被追问原因。', updated: '2026-11-29' },
        { id: 'mem-3', type: '事实', content: '正在读一本关于海洋的书，进度第三章。', updated: '2026-12-01' },
        { id: 'mem-4', type: '偏好', content: '称呼用「阿岚」即可，不需要敬称。', updated: '2026-11-28' }
      ],
      'p-2': [
        { id: 'mem-5', type: '事实', content: '新加入夜航群，只在群内互动。', updated: '2026-11-30' }
      ],
      'g-1': [
        { id: 'mem-6', type: '边界', content: '群规：23:00 后保持安静。', updated: '2026-11-26' }
      ],
      'p-3': [
        { id: 'mem-7', type: '偏好', content: '偶尔分享音乐，不需要长回复。', updated: '2026-11-27' }
      ]
    },
    memoryDelete: null,
    memoryClear: false,
    memoryError: '',
    identityMerged: false,
    audienceShared: false,
    identityConfirm: null,
    proposalNotice: null,
    robot: {
      baseline: clone(ROBOT_BASELINE),
      draft: clone(ROBOT_BASELINE),
      version: 7,
      secretMode: 'keep',
      secretValue: '',
      secretVersion: 3,
      lastSaved: null,
      conflict: null,
      conflictChoices: {},
      saveError: '',
      discardConfirm: false,
      savedNotice: null,
      touched: { persona: false, model: false, interaction: false, space: false }
    },
    stickers: [
      { id: 's-1', name: '晚安-合成.png', summary: '晚安表情', tags: ['晚安', '夜间'], category: '日常', thumb: 'a' },
      { id: 's-2', name: '收到-合成.png', summary: '收到确认', tags: ['收到', '确认'], category: '日常', thumb: 'b' },
      { id: 's-3', name: '雨天-合成.png', summary: '雨天场景', tags: ['天气'], category: '场景', thumb: 'c' }
    ],
    sticker: {
      file: null, error: '', editId: null, editTags: '', deleteId: null, notice: '',
      upload: { fileName: '', summary: '', tags: '', category: '日常' }, viewId: null
    },
    qzone: {
      loggedIn: false, lastPoll: null, error: '', published: [], checkNote: '',
      text: '', image: false, rights: ['4'], commentPolicy: '人工确认',
      loginStage: 'idle', publishStage: 'idle', pollStage: 'idle', pollResults: [],
      publishMessage: '', commentStatus: '未知'
    },
    extensions: { pendingEnable: null, enabled: {}, notice: '' },
    debug: {
      active: false, version: 3, serverVersion: 3, startConfirm: false, stopConfirm: false,
      pending: { tone: '克制·简短', model: 'deepseek-chat' }, conflict: null, refreshed: false,
      error: '', history: [], startedAt: null, lastApplied: null
    },
    backup: {
      createPending: null, uploadFile: null, uploadNote: '', uploadTarget: 'backups/2026-12-02-新目录',
      uploadError: null, uploadSuccess: null, failDemoDone: false, notice: null, validateNotice: null
    },
    backups: [
      { id: 'bk-20261201-0300', createdAt: '2026-12-01 03:00', kind: '自动 · 30min', size: '18.4 MB', status: '已创建', validated: false, precheck: false },
      { id: 'bk-20261130-0310', createdAt: '2026-11-30 03:10', kind: '自动 · 每日', size: '18.1 MB', status: '已创建', validated: false, precheck: false },
      { id: 'bk-20261129-1502', createdAt: '2026-11-29 15:02', kind: '手动 · 合成', size: '17.9 MB', status: '已校验（≠恢复）', validated: true, precheck: false }
    ],
    diagnostics: {
      reconnect: 'idle', reconnectConfirm: false, reconnectNote: '',
      lists: { allow: ['group:1024', 'user:10001'], deny: ['group:9999'] },
      listDelete: null, listError: '',
      routeOpen: false
    },
    ui: {}
  };

  var BASE_TITLE = 'bot-clotho';
  var MAIN_ROOT = { run: 'run', connections: 'run', config: 'run', detail: 'run', activity: 'run', 'activity-detail': 'run', objects: 'objects', 'object-detail': 'objects', memory: 'objects', robot: 'robot', 'robot-editor': 'robot', 'robot-review': 'robot', maintenance: 'maintenance', diagnostics: 'maintenance', debug: 'maintenance', backup: 'maintenance' };

  function parseRoute() {
    var raw = (location.hash || '#/run').replace(/^#/, '');
    if (!raw) raw = '/run';
    var parts = raw.split('/').filter(Boolean);
    if (parts.length === 0) return { name: 'run', key: 'run', params: [], title: '运行总览' };
    var root = parts[0];
    if (root === 'run') {
      if (parts.length === 1) return { name: 'run', key: 'run', params: [], title: '运行总览' };
      if (parts[1] === 'connections') {
        if (parts.length === 2) return { name: 'connections', key: 'connections', params: [], title: '连接' };
        if (parts[2] === 'config') return { name: 'connection-config', key: 'connection-config', params: [], title: '新建连接' };
        return { name: 'connection-detail', key: 'connection-detail', params: [parts[2]], title: '连接详情' };
      }
      if (parts[1] === 'activity') {
        if (parts.length === 2) return { name: 'activity', key: 'activity', params: [], title: '活动' };
        return { name: 'activity-detail', key: 'activity-detail', params: [parts[2]], title: '记录详情' };
      }
      return { name: 'notfound', key: 'notfound', params: [], title: '页面不存在' };
    }
    if (root === 'objects') {
      if (parts.length === 1) return { name: 'objects', key: 'objects', params: [], title: '会话与对象' };
      if (parts[1] === 'memory') return { name: 'memory', key: 'memory', params: [], title: '对象记忆' };
      if (parts.length >= 3) return { name: 'object-detail', key: 'object-detail', params: [parts[1], parts[2]], title: '对象详情' };
      return { name: 'notfound', key: 'notfound', params: [], title: '页面不存在' };
    }
    if (root === 'robot') {
      if (parts.length === 1) return { name: 'robot', key: 'robot', params: [], title: '机器人' };
      if (parts[1] === 'review') return { name: 'robot-review', key: 'robot-review', params: [], title: '核对变更' };
      if (PURPOSE_ORDER.indexOf(parts[1]) !== -1) {
        return { name: 'robot-editor', key: 'robot-' + parts[1], params: [parts[1]], title: PURPOSE_LABELS[parts[1]] + '配置' };
      }
      return { name: 'notfound', key: 'notfound', params: [], title: '页面不存在' };
    }
    if (root === 'maintenance') {
      if (parts.length === 1) return { name: 'maintenance', key: 'maintenance', params: [], title: '维护' };
      if (parts[1] === 'diagnostics') return { name: 'diagnostics', key: 'diagnostics', params: [], title: '诊断' };
      if (parts[1] === 'debug') return { name: 'debug', key: 'debug', params: [], title: '调试' };
      if (parts[1] === 'backup') return { name: 'backup', key: 'backup', params: [], title: '备份' };
      return { name: 'notfound', key: 'notfound', params: [], title: '页面不存在' };
    }
    return { name: 'notfound', key: 'notfound', params: [], title: '页面不存在' };
  }

  function findConnection(id) {
    if (state.connNew && state.connNew.id === id) return state.connNew;
    for (var i = 0; i < state.connections.length; i++) if (state.connections[i].id === id) return state.connections[i];
    return null;
  }
  function findObject(id) {
    for (var i = 0; i < OBJECTS.length; i++) if (OBJECTS[i].id === id) return OBJECTS[i];
    return null;
  }
  function findRecord(id) {
    for (var i = 0; i < ACTIVITY_RECORDS.length; i++) if (ACTIVITY_RECORDS[i].id === id) return ACTIVITY_RECORDS[i];
    return null;
  }
  function objectName(id) { var o = findObject(id); return o ? o.name : id; }
  function objectKindLabel(kind) { return kind === 'group' ? '群' : '个人'; }
  function scopedObject() { return state.scope.objectId ? findObject(state.scope.objectId) : null; }

  function connectionStatusLabel(status) {
    return {
      running: ['运行中', 'ok'],
      stopped: ['已停止', 'warn'],
      disabled: ['未启用', 'muted'],
      checking: ['就绪检查中', 'warn'],
      'not-ready': ['未就绪', 'err'],
      ready: ['已就绪 · 未启动', 'ok']
    }[status] || [status, 'muted'];
  }
  function badge(text, variant) {
    return '<span class="badge ' + esc(variant || '') + '">' + esc(text) + '</span>';
  }
  function dot(variant) { return '<span class="dot ' + esc(variant || '') + '" aria-hidden="true"></span>'; }

  function setFlash(type, text) {
    state.flash = { type: type || 'info', text: text };
  }
  function clearFlash() { state.flash = null; }
  function renderFlash() {
    if (!state.flash) { flashHost.innerHTML = ''; return; }
    flashHost.innerHTML = '<div class="flash ' + esc(state.flash.type) + '" role="status">' +
      '<span>' + esc(state.flash.text) + '</span>' +
      '<button type="button" class="quiet" data-action="dismiss-flash" aria-label="关闭提示">关闭</button>' +
      '</div>';
  }

  function go(hash, flashType, flashText) {
    state.pendingFlash = flashText ? { type: flashType || 'info', text: flashText } : null;
    if (location.hash === hash) {
      if (state.pendingFlash) { state.flash = state.pendingFlash; state.pendingFlash = null; }
      render();
    } else {
      location.hash = hash;
    }
  }

  function pageHead(opts) {
    return '<div class="page-head">' +
      (opts.crumb ? '<div class="crumb">' + opts.crumb + '</div>' : '') +
      '<h1 tabindex="-1">' + esc(opts.title) + '</h1>' +
      (opts.lede ? '<p class="lede">' + opts.lede + '</p>' : '') +
      (opts.actions ? '<div class="actions head-actions">' + opts.actions + '</div>' : '') +
      '</div>';
  }

  function factRows(rows) {
    return '<dl class="facts">' + rows.map(function (row) {
      return '<div><dt>' + esc(row[0]) + '</dt><dd>' + row[1] + '</dd></div>';
    }).join('') + '</dl>';
  }

  function emptyBlock(text, extra) {
    return '<div class="empty"><p>' + esc(text) + '</p>' + (extra || '') + '</div>';
  }

  function progressBar(done, total) {
    return '<span class="badge">' + done + ' / ' + total + ' 步</span>';
  }

  function flowBanner(flow) {
    var data = {
      connection: {
        title: '连续任务 1 · 新连接：保存 ≠ 启动 ≠ 就绪',
        intro: '从“新建连接”开始，全程用合成 OneBot。保存后必须显式启用并启动，未通过就绪检查时不显示成功。',
        steps: [
          ['保存为默认停用', !!(state.connNew)],
          ['显式启用连接', !!(state.connNew && state.connNew.enabled)],
          ['启动后进入就绪检查', !!(state.connNew && ['checking', 'not-ready', 'ready', 'running'].indexOf(state.connNew.status) !== -1)],
          ['未就绪状态可见', !!state.connFlow.notReadySeen],
          ['显式就绪后启动', !!(state.connNew && state.connNew.status === 'running')]
        ],
        next: state.connNew ? '#/run/connections/' + state.connNew.id : '#/run/connections/config'
      },
      scope: {
        title: '连续任务 2 · 对象范围：翻页、失败、返回与记忆',
        intro: '从对象范围进入活动账本。失败保留页码；打开记录再返回时恢复页码、滚动与焦点；记忆写入只作用于当前对象。',
        steps: [
          ['限定对象范围并进入活动', !!state.scope.objectId],
          ['已到活动第 2 页', state.activity.page >= 2 || state.scopeFlow.page2],
          ['下一页失败但保留页码', state.scopeFlow.failureSeen],
          ['打开记录并返回', state.scopeFlow.returned],
          ['当前范围记忆已增删/清空', state.scopeFlow.memoryChanged]
        ],
        next: state.scope.objectId ? '#/run/activity' : '#/objects'
      },
      config: {
        title: '连续任务 3 · 四用途草稿：核对、409 与逐字段解决',
        intro: '人格、模型、互动、空间四个页面共用一个内存草稿。保存时模拟 409，按字段选择我的草稿或最新服务端；秘密永不回显。',
        steps: [
          ['四个用途至少各改一处', PURPOSE_ORDER.every(function (p) { return state.robot.touched[p]; })],
          ['跨页草稿仍在', dirtyRobotKeys().length > 0 || !!state.robot.lastSaved],
          ['保存触发 409 冲突', !!state.robot.conflict || !!state.robot.lastSaved],
          ['逐字段选择并写入', !!state.robot.lastSaved],
          ['保留服务端无关更新', !!state.robot.lastSaved]
        ],
        next: '#/robot/persona'
      },
      debug: {
        title: '连续任务 4 · 调试与备份：冲突、确认与校验',
        intro: '调试启动需要显式确认；版本冲突不覆盖，刷新后重新确认；备份上传失败保留上下文，校验不等于恢复。',
        steps: [
          ['确认开始调试', state.debug.history.some(function (h) { return h.type === 'start'; })],
          ['版本冲突且未覆盖', state.debug.history.some(function (h) { return h.type === 'conflict'; })],
          ['刷新后重新确认写入', state.debug.history.some(function (h) { return h.type === 'applied'; })],
          ['停止调试', state.debug.history.some(function (h) { return h.type === 'stop'; })],
          ['备份上传失败保留上下文', !!state.backup.uploadError]
        ],
        next: '#/maintenance/debug'
      }
    }[flow];
    if (!data) return '';
    var done = data.steps.filter(function (s) { return s[1]; }).length;
    return '<section class="notice info" data-flow="' + esc(flow) + '">' +
      '<div class="panel-head"><strong>' + esc(data.title) + '</strong>' + progressBar(done, data.steps.length) + '</div>' +
      '<details><summary>查看演示步骤</summary><p class="hint">' + esc(data.intro) + '</p>' +
      '<ul class="stack-tight" style="margin:10px 0 0;padding-left:20px">' + data.steps.map(function (s) {
        return '<li data-flow-step="' + esc(s[0]) + '" data-done="' + (s[1] ? '1' : '0') + '">' + (s[1] ? '✓ ' : '○ ') + esc(s[0]) + '</li>';
      }).join('') + '</ul>' +
      '<div class="actions"><a class="btn" href="' + esc(data.next) + '">继续此流程</a></div></details>' +
      '</section>';
  }

  function purposeDirtyKeys(purpose) {
    var keys = PURPOSE_DEFS[purpose].map(function (f) { return f.key; });
    if (purpose === 'model' && state.robot.secretMode === 'new') keys.push('aiApiKey');
    return keys.filter(function (key) {
      if (key === 'aiApiKey') return true;
      return !same(state.robot.draft[key], state.robot.baseline[key]);
    });
  }
  function dirtyRobotKeys() {
    var keys = Object.keys(state.robot.baseline).filter(function (key) {
      return FIELD_LABELS[key] && !same(state.robot.draft[key], state.robot.baseline[key]);
    });
    if (state.robot.secretMode === 'new') keys.push('aiApiKey');
    return keys;
  }
  function robotValueLabel(key, value) {
    if (key === 'aiApiKey') {
      return state.robot.secretValue ? '将写入新秘密（值不回显）' : '将写入新秘密（尚未填写）';
    }
    if (typeof value === 'boolean') return boolLabel(value);
    return String(value == null ? '（空）' : value);
  }

  function activeConnectionCount() {
    return state.connections.filter(function (c) { return c.status === 'running'; }).length;
  }
  function filteredActivity() {
    var f = state.activity.applied;
    return ACTIVITY_RECORDS.filter(function (r) {
      if (state.scope.objectId && r.objectId !== state.scope.objectId) return false;
      if (f.channel !== 'all' && r.channel !== f.channel) return false;
      if (f.q) {
        var hay = (r.summary + ' ' + r.body + ' ' + objectName(r.objectId) + ' ' + r.actor).toLowerCase();
        if (hay.indexOf(f.q.toLowerCase()) === -1) return false;
      }
      if (f.from && r.time.slice(0, 10) < f.from) return false;
      if (f.to && r.time.slice(0, 10) > f.to) return false;
      return true;
    });
  }
  function activityTotalPages() { return Math.max(1, Math.ceil(filteredActivity().length / 3)); }

  function runningCount() {
    var list = state.connections.slice();
    if (state.connNew) list.push(state.connNew);
    return list.filter(function (c) { return c.status === 'running'; }).length;
  }

  function renderRun() {
    var drafts = dirtyRobotKeys().length;
    var flowCards = [
      { id: 'connection', no: '1', title: '新连接：保存 ≠ 启动', description: '默认停用保存，显式启用、启动，并在未就绪时不假装成功。', href: state.connNew ? '#/run/connections/' + state.connNew.id : '#/run/connections/config', label: '从新建连接开始' },
      { id: 'scope', no: '2', title: '对象范围：翻页与返回', description: '对象范围 → 活动第 2 页 → 失败保留 → 返回焦点 → 同范围记忆。', href: '#/objects', label: '从对象目录开始' },
      { id: 'config', no: '3', title: '四用途草稿：409 逐字段', description: '人格、模型、互动、空间跨页暂存，冲突逐字段选择，秘密不回显。', href: '#/robot/persona', label: '从人格配置开始' },
      { id: 'debug', no: '4', title: '调试与备份：确认和校验', description: '调试版本冲突不覆盖；备份上传失败保留上下文，validate ≠ restore。', href: '#/maintenance/debug', label: '从调试开始' }
    ];
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / 总览',
        title: '运行总览',
        lede: '这是离线可点击原型：所有账号、记录、版本和状态都是合成数据。页面不会发请求、不会写真实存储，也不会启动任何服务。',
        actions: '<a class="btn" href="#/run/connections">查看连接</a><a class="btn" href="#/run/activity">查看活动</a><a class="btn" href="#/maintenance/diagnostics">诊断与路由覆盖</a>'
      }) +
      '<div class="grid-3">' +
        '<section class="card"><div class="status-line">' + dot('ok') + '<span class="status-strong">' + activeConnectionCount() + ' 个连接运行中</span></div><p class="hint">主连接为合成 OneBot；不代表真实进程。</p></section>' +
        '<section class="card"><div class="status-line">' + dot('warn') + '<span class="status-strong">' + (state.debug.active ? '调试覆盖开启' : '调试关闭') + '</span></div><p class="hint">调试是内存 overlay，重启即关闭。</p></section>' +
        '<section class="card"><div class="status-line">' + dot(drafts ? 'warn' : 'ok') + '<span class="status-strong">' + (drafts ? drafts + ' 项配置未提交' : '机器人配置已同步') + '</span></div><p class="hint">保存配置不等于已加载；原型不会重启。</p></section>' +
      '</div>' +
      '<section class="card" aria-label="暂停与恢复演示"><div class="panel-head"><div><h2>互动开关</h2><p id="pause-status">' + (state.paused ? '已暂停互动（合成）' : '互动未暂停（合成）') + '</p></div><button class="btn" data-action="pause-ask">' + (state.paused ? '恢复互动' : '暂停互动') + '</button></div><p class="hint">仅演示全局暂停操作，不停止连接或服务，也不撤销已开始的发送与计费。</p>' +
      (state.pauseConfirm ? '<div class="notice" role="group" aria-label="确认互动开关"><p>确认' + (state.paused ? '恢复' : '暂停') + '互动？本操作只修改原型内存。</p><div class="actions"><button class="btn primary" data-action="pause-confirm">确认' + (state.paused ? '恢复' : '暂停') + '</button><button class="btn" data-action="pause-cancel">取消</button></div></div>' : '') + '</section>' +
      '<h2>四条连续任务</h2>' +
      '<div class="grid-2">' +
        '<div class="stack">' + flowCards.map(function (f) {
          return '<section class="card"><div class="panel-head"><div><span class="eyebrow">流程 ' + f.no + '</span><h3>' + esc(f.title) + '</h3></div><a class="btn small" href="' + esc(f.href) + '">' + esc(f.label) + '</a></div><p class="hint">' + esc(f.description) + '</p></section>';
        }).join('') + '</div>' +
        '<div class="stack">' +
          '<section class="card"><h3>近三条活动（合成）</h3><div class="rows">' + ACTIVITY_RECORDS.slice(0, 3).map(activityRow).join('') + '</div><p class="hint"><a href="#/run/activity">打开活动账本</a> · 当前范围：' + (state.scope.objectId ? esc(state.scope.name) : '全部对象') + '</p></section>' +
          '<section class="card"><h3>可点击范围</h3><dl class="facts compact"><div><dt>路由类</dt><dd>16 类页面</dd></div><div><dt>展开场景</dt><dd>19 个（机器人编辑器 4 个用途标签）</dd></div><div><dt>写权限</dt><dd>只有本原型的静态文件与 T02 私有记录；无真实 API</dd></div></dl><p class="hint"><a href="#/maintenance/diagnostics">在诊断页查看 16 类路由清单</a></p></section>' +
        '</div>' +
      '</div>' +
      '<p class="offline-note">离线原型 · 不连接 127.0.0.1:3210/3001 · 不读取 data/、.env、NapCat 或任何凭据 · 不保证模型路由。</p>' +
      '</div>';
  }

  function activityRow(record) {
    return '<a class="row" href="#/run/activity/' + esc(record.id) + '" data-activity-link="' + esc(record.id) + '">' +
      '<div class="row-main"><strong>' + esc(record.summary) + '</strong><small>' + esc(record.time) + ' · ' + esc(objectName(record.objectId)) + ' · ' + esc(record.channel) + '</small></div>' +
      '<div class="row-tail">' + badge(record.status) + '<span aria-hidden="true">→</span></div></a>';
  }

  function connectionRows() {
    var all = state.connections.slice();
    if (state.connNew) all.unshift(state.connNew);
    return all.map(function (c) {
      var st = connectionStatusLabel(c.status);
      return '<a class="row" href="#/run/connections/' + esc(c.id) + '">' +
        '<div class="row-main"><strong>' + esc(c.name) + '</strong><small>Bot ' + esc(c.botId) + ' · 账号 ' + esc(c.account) + ' · ' + esc(c.note) + '</small></div>' +
        '<div class="row-tail">' + dot(st[1]) + badge(st[0], st[1] === 'muted' ? '' : st[1]) + '<span aria-hidden="true">→</span></div></a>';
    }).join('');
  }

  function renderConnections() {
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / 连接',
        title: '连接',
        lede: '连接状态是合成的。保存配置不会启动，启动也不会跳过就绪检查；切换账号需要显式确认。',
        actions: '<a class="btn primary" href="#/run/connections/config">新建连接</a><a class="btn" href="#/maintenance/diagnostics">查看 OneBot 诊断</a>'
      }) +
      flowBanner('connection') +
      '<div class="toolbar"><h2>全部连接</h2><span class="hint">' + (state.connections.length + (state.connNew ? 1 : 0)) + ' 个 · 均为合成</span></div>' +
      '<div class="rows">' + connectionRows() + '</div>' +
      '<div class="notice warn"><strong>保存、启动、就绪是三件事。</strong><p>保存只写入配置草稿；启动要显式发起并检查 OneBot 就绪；未就绪不能显示运行成功。原型不发起真实连接。</p></div>' +
      '</div>';
  }

  function connectionFormField(field, label, value, options) {
    var opts = options || {};
    var input;
    if (opts.type === 'checkbox') {
      input = '<label class="inline-check"><input type="checkbox" id="cf-' + esc(field) + '" data-form-field="' + esc(field) + '"' + (value ? ' checked' : '') + '><span>' + label + (opts.hint ? '<small>' + esc(opts.hint) + '</small>' : '') + '</span></label>';
      return input;
    }
    if (opts.type === 'textarea') {
      input = '<textarea id="cf-' + esc(field) + '" data-form-field="' + esc(field) + '">' + esc(value) + '</textarea>';
    } else {
      input = '<input id="cf-' + esc(field) + '" data-form-field="' + esc(field) + '" type="' + esc(opts.type || 'text') + '" value="' + esc(value) + '"' + (opts.placeholder ? ' placeholder="' + esc(opts.placeholder) + '"' : '') + (opts.inputmode ? ' inputmode="' + esc(opts.inputmode) + '"' : '') + '>';
    }
    return '<div class="field"><label for="cf-' + esc(field) + '">' + esc(label) + (opts.required ? ' <span class="required">*</span>' : '') + '</label>' + input + (opts.hint ? '<small>' + esc(opts.hint) + '</small>' : '') + '</div>';
  }

  function renderConnectionConfig() {
    var d = state.connectionDraft;
    var review = state.connectionReview;
    var errors = state.connectionErrors.length ? '<div class="notice err"><strong>还不能保存</strong><ul>' + state.connectionErrors.map(function (e) { return '<li>' + esc(e) + '</li>'; }).join('') + '</ul></div>' : '';
    var reviewBlock = '<div id="connection-review">' + (review ?
      '<section class="card"><div class="panel-head"><div><h3>核对：将要保存的连接</h3><p class="hint">以下只是将要写入的合成草稿。</p></div>' + badge('未保存', 'warn') + '</div>' +
      '<dl class="facts compact"><div><dt>名称</dt><dd>' + esc(review.name) + '</dd></div><div><dt>Bot ID</dt><dd>' + esc(review.botId) + '</dd></div><div><dt>账号</dt><dd>' + esc(review.account) + '</dd></div><div><dt>WebSocket</dt><dd><code>' + esc(review.wsUrl) + '</code></dd></div><div><dt>保存后</dt><dd>' + (review.enabled ? '已启用，但不会自动启动' : '保持停用；需要显式启用') + '</dd></div></dl>' +
      '<p class="notice warn"><strong>保存不会启动连接，也不会检查 OneBot 就绪。</strong> 保存后请到连接详情显式启用和启动。</p></section>' :
      '<p class="hint">先填写并点击“核对配置”。核对完成前不能保存。</p>') + '</div>';
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / <a href="#/run/connections">连接</a> / 新建',
        title: '新建连接',
        lede: '这是一个默认停用的合成连接。所有字段只存在本页内存，不写入真实配置、不读取凭据。'
      }) +
      flowBanner('connection') +
      errors +
      '<form id="connection-form" class="form" data-form="connection" novalidate>' +
        connectionFormField('name', '连接名称', d.name, { required: true, placeholder: '例如：新连接 · 合成', hint: '只用于本原型展示。' }) +
        '<div class="form-row">' +
          connectionFormField('botId', 'Bot ID', d.botId, { required: true, placeholder: '5 位合成数字', inputmode: 'numeric' }) +
          connectionFormField('account', 'OneBot 账号', d.account, { required: true, placeholder: '5 位合成数字', inputmode: 'numeric' }) +
        '</div>' +
        connectionFormField('wsUrl', 'WebSocket 地址', d.wsUrl, { required: true, hint: '原型不连接本地址，只做格式提示；真实边界由服务端校验。' }) +
        connectionFormField('note', '备注', d.note, { type: 'textarea', hint: '可记录用途或维护窗口。' }) +
        connectionFormField('enabled', '保存后启用连接', d.enabled, { type: 'checkbox', hint: '默认不勾选。即使勾选，保存也不会启动。' }) +
        '<div class="form-actions">' +
          '<button type="button" class="primary" data-action="review-connection">核对配置</button>' +
          '<button type="button" id="save-connection" data-action="save-connection"' + (review ? '' : ' disabled') + '>保存连接</button>' +
          '<a class="btn quiet" href="#/run/connections">取消</a>' +
        '</div>' +
      '</form>' +
      reviewBlock +
      '<div class="notice info"><strong>安全边界</strong><p>原型不读取 NapCat Cookie、QQ 凭据或 AI Key；WebSocket 字段只显示文本。保存结果只写本页内存，刷新即丢失。</p></div>' +
      '</div>';
  }

  function renderConnectionDetail(id) {
    var c = findConnection(id);
    if (!c) {
      return '<div class="page">' + pageHead({ crumb: '<a href="#/run/connections">连接</a> / 未知', title: '连接不存在', lede: '这个合成连接 ID 不在原型数据里。' }) + '<a class="btn" href="#/run/connections">返回连接列表</a></div>';
    }
    if (id === 'conn-new' || (state.connNew && c.id === state.connNew.id)) state.connFlow.ready = c.readyFlag || c.status === 'ready';
    var st = connectionStatusLabel(c.status);
    var lifecycle = [
      ['已保存', true, '配置写入内存；不代表已启用或已启动。'],
      ['已启用', c.enabled, c.enabled ? '允许发起启动，但尚未启动。' : '默认停用；需要显式启用。'],
      ['就绪检查', ['checking', 'not-ready', 'ready', 'running'].indexOf(c.status) !== -1, c.status === 'checking' ? '检查中，不能显示成功。' : c.status === 'not-ready' ? '未就绪：OneBot 账号未登录或端口不可达（合成）。' : c.status === 'ready' ? '已就绪，但仍未启动。' : '尚未检查。'],
      ['运行中', c.status === 'running', c.status === 'running' ? '合成状态：运行中；未连接真实服务。' : '未运行。']
    ];
    var readinessNotice = '';
    if (c.status === 'checking') {
      readinessNotice = '<div class="notice warn"><strong>就绪检查进行中</strong><p>已发出启动请求，但尚未得到就绪结果。原型不会把“已请求”当成“已启动”。</p><div class="actions"><button type="button" data-action="check-readiness" data-connection="' + esc(c.id) + '">检查就绪结果</button></div></div>';
    } else if (c.status === 'not-ready') {
      readinessNotice = '<div class="notice err"><strong>未就绪 · 不能启动</strong><p>合成原因：OneBot 账号未登录（或端口不可达）。未就绪不等于启动成功。</p><div class="actions"><button type="button" data-action="simulate-ready" data-connection="' + esc(c.id) + '">模拟 OneBot 就绪</button><button type="button" data-action="check-readiness" data-connection="' + esc(c.id) + '">重新检查</button></div></div>';
    } else if (c.status === 'ready') {
      readinessNotice = '<div class="notice ok"><strong>已就绪 · 仍未启动</strong><p>现在可以显式启动。就绪只说明可以尝试连接。</p></div>';
    } else if (c.status === 'running') {
      readinessNotice = '<div class="notice ok"><strong>运行中（合成）</strong><p>没有真实 OneBot 会话；停止或切换都只改变原型状态。</p></div>';
    }

    var actions = '';
    if (!c.enabled && c.status !== 'running') actions += '<button type="button" class="primary" data-action="enable-connection" data-connection="' + esc(c.id) + '">启用连接（不启动）</button>';
    if (c.enabled && c.status !== 'running' && c.status !== 'checking' && c.status !== 'not-ready') actions += '<button type="button" class="primary" data-action="start-connection" data-connection="' + esc(c.id) + '">' + (c.status === 'ready' ? '启动连接' : '启动并检查就绪') + '</button>';
    if (c.enabled && c.status !== 'running' && c.status !== 'checking') actions += '<button type="button" data-action="disable-connection" data-connection="' + esc(c.id) + '">停用连接</button>';
    if (c.status === 'running' || c.status === 'stopped') actions += '<button type="button" class="danger" data-action="stop-connection-ask" data-connection="' + esc(c.id) + '">停止连接</button>';
    if (c.status === 'running') actions += '<button type="button" data-action="switch-account-ask" data-connection="' + esc(c.id) + '">切换目标账号</button>';
    actions += '<a class="btn quiet" href="#/run/connections">返回连接列表</a>';

    var confirmBlock = '';
    if (state.connConfirm && state.connConfirm.id === c.id) {
      if (state.connConfirm.type === 'stop') {
        confirmBlock = '<div class="confirm"><strong>确认停止「' + esc(c.name) + '」？</strong><p>停止会取消合成运行状态；不会撤销已经发生的消息或费用，也不会补发未知消息。</p><div class="actions"><button type="button" class="danger" data-action="stop-connection-confirm" data-connection="' + esc(c.id) + '">确认停止</button><button type="button" data-action="cancel-connection-confirm">取消</button></div></div>';
      }
      if (state.connConfirm.type === 'switch') {
        confirmBlock = '<div class="confirm"><strong>切换「' + esc(c.name) + '」的目标账号</strong><p>切换只改变目标账号；不会重新验证消息权限，也不会补发 unknown 消息。合成操作。</p><div class="field"><label for="switch-account">目标合成账号</label><input id="switch-account" value="' + esc(state.connSwitchAccount) + '" inputmode="numeric" placeholder="例如 10002"><small>必须是数字；原型不连接真实账号。</small></div><div class="actions"><button type="button" class="primary" data-action="switch-account-confirm" data-connection="' + esc(c.id) + '">确认切换</button><button type="button" data-action="cancel-connection-confirm">取消</button></div></div>';
      }
    }

    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / <a href="#/run/connections">连接</a> / ' + esc(c.name),
        title: c.name,
        lede: '连接的身份、状态与就绪检查都是合成演示。' + (c.id === 'conn-new' ? ' 这是连续任务 1 新建的连接。' : ''),
        actions: actions
      }) +
      flowBanner('connection') +
      '<div class="grid-2">' +
        '<div>' +
          '<section class="card"><div class="panel-head"><h2>状态</h2><div class="status-line">' + dot(st[1]) + badge(st[0], st[1] === 'muted' ? '' : st[1]) + '</div></div>' +
          readinessNotice +
          '<h3>生命周期</h3><ol class="stack-tight" style="padding-left:22px">' + lifecycle.map(function (s) {
            return '<li><strong>' + esc(s[0]) + '</strong> ' + (s[1] ? badge('已完成', 'ok') : badge('未完成')) + '<br><small>' + esc(s[2]) + '</small></li>';
          }).join('') + '</ol>' +
          confirmBlock +
          '</section>' +
          '<section class="card"><h2>连接信息</h2>' +
          factRows([
            ['连接 ID', '<code>' + esc(c.id) + '</code>'],
            ['Bot ID', esc(c.botId)],
            ['目标账号', esc(c.account)],
            ['WebSocket', '<code>' + esc(c.wsUrl) + '</code>'],
            ['最近心跳', c.lastSeen ? esc(c.lastSeen) + ' <span class="badge synth">合成</span>' : '无'],
            ['备注', esc(c.note || '（无）')]
          ]) +
          '</section>' +
        '</div>' +
        '<div class="stack">' +
          '<section class="card"><h3>为什么不能自动成功？</h3><p>保存只代表配置已暂存。启用只是允许启动。启动后还需要 OneBot 账号、端口和握手都就绪；任何一步未完成都只显示等待或失败。</p><dl class="facts compact"><div><dt>保存</dt><dd>默认停用，不发启动请求</dd></div><div><dt>就绪</dt><dd>检查结果未知时保持等待，不显示成功</dd></div><div><dt>切换</dt><dd>显式确认；不重验权限、不补发 unknown</dd></div></dl></section>' +
          '<section class="card"><h3>下一步</h3><p class="hint">完成连续任务需要：保存 → 显式启用 → 启动 → 检查到“未就绪” → 模拟就绪 → 再次启动。</p><a class="btn" href="#/run/connections">返回列表</a></section>' +
        '</div>' +
      '</div>' +
      '</div>';
  }

  function filterDirty() { return !same(state.activity.draft, state.activity.applied); }
  function scopeBanner() {
    if (state.scope.objectId) {
      var obj = scopedObject();
      return '<div class="scope-bar"><div><span class="eyebrow">当前任务范围</span><br><strong>' + esc(state.scope.name) + '</strong> ' + badge(state.scope.kind === 'group' ? '群' : '个人', 'existing') + ' <span class="hint">仅此对象；不是身份范围。</span></div><div class="actions"><button type="button" class="quiet small" data-action="clear-scope">清除范围</button></div></div>';
    }
    return '<div class="scope-bar"><div><span class="eyebrow">当前任务范围</span><br><strong>全部对象</strong> <span class="hint">未限定；活动与记忆不会跨范围写入。</span></div><div class="actions"><a class="btn small" href="#/objects">选择对象</a></div></div>';
  }

  function activityExportText() {
    var rows = filteredActivity();
    var start = (state.activity.page - 1) * 3;
    var pageRows = rows.slice(start, start + 3);
    var f = state.activity.applied;
    return 'bot-clotho 离线原型 · 合成活动导出\n' +
      '导出条件：关键词=' + (f.q || '（无）') + '；通道=' + (f.channel === 'all' ? '全部' : f.channel) + '；起始=' + (f.from || '（无）') + '；结束=' + (f.to || '（无）') + '\n' +
      '对象范围：' + (state.scope.objectId ? state.scope.name : '全部对象') + '\n' +
      '当前页：' + state.activity.page + ' / ' + activityTotalPages() + '；仅导出当前已应用条件与当前页\n' +
      '注意：这不是不可变快照，也不能当作审计原件；真实导出由服务端生成。\n\n' +
      '记录ID\t时间\t对象\t通道\t状态\t摘要\n' +
      pageRows.map(function (r) {
        return [r.id, r.time, objectName(r.objectId), r.channel, r.status, r.summary].join('\t');
      }).join('\n');
  }

  function renderActivity() {
    var rows = filteredActivity();
    var total = activityTotalPages();
    if (state.activity.page > total) state.activity.page = total;
    var start = (state.activity.page - 1) * 3;
    var pageRows = rows.slice(start, start + 3);
    var f = state.activity.draft;
    var dirty = filterDirty();
    var failure = state.activity.failure ? '<div class="notice err" data-testid="activity-failure"><strong>下一页加载失败（合成）</strong><p>请求未完成；当前仍是第 ' + state.activity.page + ' 页，已应用条件、表格内容与焦点都保留。失败不会把页码推进到不确定状态。</p><div class="actions"><button type="button" class="primary" data-action="retry-activity-next">重试下一页</button><button type="button" data-action="dismiss-activity-failure">留在本页</button></div></div>' : '';
    var backNotice = state.activity.backNotice ? '<div class="notice info" data-testid="activity-return-notice"><strong>已返回活动列表</strong><p>已恢复第 ' + state.activity.page + ' 页、已应用条件、滚动位置，并把焦点放回刚才打开的记录。' + (state.scopeFlow.returned ? ' 连续任务 2 的返回步骤已完成。' : '') + '</p></div>' : '';
    var pageInfo = '第 ' + state.activity.page + ' 页 · 本页 ' + pageRows.length + ' 条' + (state.activity.page >= total ? ' · 已到末页' : ' · 可继续加载');
    var appliedText = '关键词 ' + (state.activity.applied.q ? '“' + esc(state.activity.applied.q) + '”' : '（无）') +
      ' · 通道 ' + (state.activity.applied.channel === 'all' ? '全部' : esc(state.activity.applied.channel)) +
      ' · 日期 ' + (state.activity.applied.from || '不限') + ' → ' + (state.activity.applied.to || '不限');
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / 活动',
        title: '活动',
        lede: '活动账本只读。筛选条件分为“草稿”和“已应用”；导出只使用已应用条件与当前页，不包含未应用的草稿。',
        actions: '<a class="btn" href="#/objects">切换对象范围</a><button type="button" data-action="open-export">导出当前页</button>'
      }) +
      flowBanner('scope') +
      scopeBanner() +
      backNotice +
      '<form id="activity-filters" class="filter-bar" data-testid="activity-filters">' +
        '<div class="field"><label for="af-q">关键词</label><input id="af-q" data-filter-field="q" value="' + esc(f.q) + '" placeholder="摘要、正文或对象"></div>' +
        '<div class="field"><label for="af-channel">通道</label><select id="af-channel" data-filter-field="channel"><option value="all"' + (f.channel === 'all' ? ' selected' : '') + '>全部</option><option value="私聊"' + (f.channel === '私聊' ? ' selected' : '') + '>私聊</option><option value="群聊"' + (f.channel === '群聊' ? ' selected' : '') + '>群聊</option></select></div>' +
        '<div class="field"><label for="af-from">起始日期</label><input id="af-from" type="date" data-filter-field="from" value="' + esc(f.from) + '"></div>' +
        '<div class="field"><label for="af-to">结束日期</label><input id="af-to" type="date" data-filter-field="to" value="' + esc(f.to) + '"></div>' +
        '<div class="actions"><button type="button" class="primary" data-action="apply-activity-filters">应用筛选</button><button type="button" data-action="clear-activity-filters">清除</button></div>' +
      '</form>' +
      '<div class="toolbar"><span class="hint" data-testid="activity-applied">已应用：' + appliedText + '</span><span class="hint" id="filter-dirty" data-dirty="' + (dirty ? '1' : '0') + '">' + (dirty ? '筛选草稿未应用，导出会使用旧条件' : '筛选条件已应用') + '</span></div>' +
      failure +
      '<div class="table-wrap" style="margin-top:14px"><table><thead><tr><th>时间</th><th>对象</th><th>通道</th><th>摘要</th><th>状态</th><th>操作</th></tr></thead><tbody>' +
        (pageRows.length ? pageRows.map(function (r) {
          return '<tr><td>' + esc(r.time) + '</td><td>' + esc(objectName(r.objectId)) + '</td><td>' + esc(r.channel) + '</td><td>' + esc(r.summary) + '</td><td>' + badge(r.status) + '</td><td><a href="#/run/activity/' + esc(r.id) + '" data-action="open-record" data-record="' + esc(r.id) + '" data-record-link="' + esc(r.id) + '">查看</a></td></tr>';
        }).join('') : '<tr><td colspan="6">没有符合已应用条件的记录。</td></tr>') +
      '</tbody></table></div>' +
      '<div class="pager"><span class="pager-info" data-testid="activity-page">' + pageInfo + '</span><div class="actions"><button type="button" data-action="activity-prev"' + (state.activity.page <= 1 ? ' disabled' : '') + '>上一页</button><button type="button" data-action="activity-next"' + (state.activity.page >= total ? ' disabled' : '') + '>下一页</button></div></div>' +
      (state.activity.exportOpen ? '<section class="card" data-testid="activity-export"><div class="panel-head"><div><h3>导出：当前已应用条件 + 当前页</h3><p class="hint">以下为原型生成的文本，不下载文件、不请求服务端。</p></div>' + badge('合成', 'synth') + '</div><textarea class="copy-box" readonly aria-label="导出文本">' + esc(activityExportText()) + '</textarea><p class="hint">真实导出应标注为按条件生成，不是不可变快照；未应用的筛选草稿不会进入导出。</p></section>' : '') +
      '<div class="notice info"><strong>返回页焦点</strong><p>从任意记录返回活动列表时，页码、已应用条件、滚动位置和刚才的行焦点都会恢复；浏览器后退也按同一规则处理。</p></div>' +
      '<p class="offline-note">活动记录均为合成；不读取真实消息库。导出文本只在本页显示。</p>' +
      '</div>';
  }

  function renderActivityDetail(id) {
    var r = findRecord(id);
    if (!r) {
      return '<div class="page">' + pageHead({ crumb: '<a href="#/run/activity">活动</a> / 未知记录', title: '记录不存在', lede: '这个合成记录 ID 不在原型数据里。' }) + '<a class="btn" href="#/run/activity">返回活动</a></div>';
    }
    var obj = findObject(r.objectId);
    var scopeMismatch = state.scope.objectId && state.scope.objectId !== r.objectId;
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / <a href="#/run/activity">活动</a> / ' + esc(r.id),
        title: '记录详情',
        lede: '合成活动记录，用于展示来源、对象、状态和返回页行为。',
        actions: '<button type="button" class="primary" data-action="back-activity">返回活动列表（恢复页码与焦点）</button><a class="btn" href="#/objects/' + esc(obj && obj.kind === 'group' ? 'group/' + r.objectId : 'person/' + r.objectId) + '">查看对象</a>'
      }) +
      flowBanner('scope') +
      (scopeMismatch ? '<div class="notice warn"><strong>记录对象不在当前任务范围</strong><p>当前范围是「' + esc(state.scope.name) + '」，这条记录属于「' + esc(obj ? obj.name : r.objectId) + '」。原型仍允许查看，但操作范围不会自动改变。</p></div>' : '') +
      '<div class="grid-2"><div class="stack">' +
        '<section class="card"><div class="panel-head"><h2>' + esc(r.summary) + '</h2>' + badge(r.status) + '</div><p style="margin-top:12px">' + esc(r.body) + '</p><div class="timeline" style="margin-top:18px"><div><strong>' + esc(r.time) + '</strong><br><small>记录写入（合成）· 来源 ' + esc(r.channel) + '</small></div><div><strong>对象：' + esc(obj ? obj.name : r.objectId) + '</strong><br><small>身份与任务范围分离；记录只属于此对象。</small></div><div><strong>当前状态：' + esc(r.status) + '</strong><br><small>原型不会修改真实记录状态。</small></div></div></section>' +
        '<section class="card"><h3>来源与边界</h3><p>' + esc(r.note) + '</p><p class="hint">不展示真实正文来源路径，也不回放真实附件；此页没有外部请求。</p></section>' +
      '</div><div class="stack">' +
        '<section class="card"><h3>记录事实</h3>' + factRows([
          ['记录 ID', '<code>' + esc(r.id) + '</code>'],
          ['对象', esc(obj ? obj.name : r.objectId) + ' · ' + esc(obj ? objectKindLabel(obj.kind) : '')],
          ['通道', esc(r.channel)],
          ['时间（合成）', esc(r.time)],
          ['当前状态', esc(r.status)],
          ['操作者', esc(r.actor)]
        ]) + '</section>' +
        '<section class="card"><h3>返回行为</h3><p>返回后会恢复进入详情前的活动页码、筛选、滚动位置，并把焦点放回“' + esc(r.summary) + '”这一行。浏览器后退也按同一规则恢复。</p><button type="button" class="primary" data-action="back-activity">返回活动列表</button></section>' +
      '</div></div>' +
      '</div>';
  }

  function objectRows() {
    var f = state.objectFilters.applied;
    return OBJECTS.filter(function (o) {
      if (f.kind !== 'all' && o.kind !== f.kind) return false;
      if (f.q) {
        var hay = (o.name + ' ' + o.handle + ' ' + o.note).toLowerCase();
        if (hay.indexOf(f.q.toLowerCase()) === -1) return false;
      }
      return true;
    }).map(function (o) {
      return '<a class="row" href="#/objects/' + (o.kind === 'group' ? 'group' : 'person') + '/' + esc(o.id) + '" data-action="open-object" data-object="' + esc(o.id) + '">' +
        '<div class="row-main"><strong>' + esc(o.name) + '</strong> ' + badge(objectKindLabel(o.kind)) + '<small>' + esc(o.handle) + ' · 身份 ' + esc(o.identity) + ' · ' + o.contexts.length + ' 个上下文</small></div>' +
        '<div class="row-tail">' + (state.scope.objectId === o.id ? badge('当前范围', 'ok') : '<span class="hint">查看</span>') + '<span aria-hidden="true">→</span></div></a>';
    }).join('');
  }

  function renderObjects() {
    var f = state.objectFilters.draft;
    var dirty = !same(state.objectFilters.draft, state.objectFilters.applied);
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / 会话与对象',
        title: '会话与对象',
        lede: '对象是任务范围的最小单位。身份合并、受众共享和记忆都不自动跨对象；查看对象也不会自动改变当前任务范围。',
        actions: '<a class="btn" href="#/objects/memory">对象记忆</a><a class="btn" href="#/run/activity">活动账本</a>'
      }) +
      flowBanner('scope') +
      scopeBanner() +
      '<form id="object-filters" class="filter-bar">' +
        '<div class="field"><label for="of-q">搜索对象</label><input id="of-q" data-object-filter-field="q" value="' + esc(f.q) + '" placeholder="名称、账号或备注"></div>' +
        '<div class="field"><label for="of-kind">类型</label><select id="of-kind" data-object-filter-field="kind"><option value="all"' + (f.kind === 'all' ? ' selected' : '') + '>全部</option><option value="person"' + (f.kind === 'person' ? ' selected' : '') + '>个人</option><option value="group"' + (f.kind === 'group' ? ' selected' : '') + '>群</option></select></div>' +
        '<div class="actions"><button type="button" class="primary" data-action="apply-object-filters">应用筛选</button><button type="button" data-action="clear-object-filters">清除</button></div>' +
      '</form>' +
      '<div class="toolbar"><span class="hint" id="object-filter-dirty">' + (dirty ? '筛选草稿未应用' : '筛选条件已应用') + '</span><span class="hint">' + OBJECTS.filter(function (o) { return !state.objectFilters.applied.kind || state.objectFilters.applied.kind === 'all' || o.kind === state.objectFilters.applied.kind; }).length + ' 个对象（合成）</span></div>' +
      '<div class="rows" style="margin-top:8px">' + objectRows() + '</div>' +
      '<div class="notice info"><strong>对象范围与身份是两层。</strong><p>进入对象详情只是“查看”，不会自动改变任务范围。需要点击“限定此对象”或“在此范围查看活动/记忆”，范围才会切换。</p></div>' +
      '<p class="offline-note">对象、身份与上下文均为合成；不读取真实账号、群成员或消息。</p>' +
      '</div>';
  }

  function renderObjectDetail(kind, id) {
    var obj = findObject(id);
    if (!obj || obj.kind !== kind) {
      return '<div class="page">' + pageHead({ crumb: '<a href="#/objects">对象</a> / 未知对象', title: '对象不存在', lede: '这个合成对象不在原型数据里。' }) + '<a class="btn" href="#/objects">返回对象目录</a></div>';
    }
    var active = state.scope.objectId === obj.id;
    var scopedRecords = ACTIVITY_RECORDS.filter(function (r) { return r.objectId === obj.id; }).slice(0, 3);
    var memories = state.memories[obj.id] || [];
    var scopeCard = '<section class="card"><div class="panel-head"><div><span class="eyebrow">任务范围</span><h2>' + (active ? '当前范围：' + esc(obj.name) : '当前范围：' + (state.scope.objectId ? esc(state.scope.name) : '全部对象')) + '</h2></div>' + (active ? badge('已限定', 'ok') : badge('未限定')) + '</div>' +
      '<p class="hint">范围决定活动、记忆和写操作的边界。查看详情不会自动限定范围。</p>' +
      '<div class="actions">' +
        (active ? '<a class="btn" href="#/run/activity">在本范围查看活动</a><a class="btn" href="#/objects/memory">在本范围查看记忆</a>' : '<button type="button" class="primary" data-action="set-scope" data-object="' + esc(obj.id) + '">限定到「' + esc(obj.name) + '」</button><button type="button" data-action="scope-open-activity" data-object="' + esc(obj.id) + '">限定并查看活动</button>') +
      '</div></section>';
    var confirm = state.identityConfirm && state.identityConfirm.objectId === obj.id ? '<div class="confirm"><strong>' + (state.identityConfirm.type === 'merge' ? '确认模拟合并身份？' : state.identityConfirm.type === 'split' ? '确认模拟拆分身份？' : '确认模拟共享受众？') + '</strong><p>' + (state.identityConfirm.type === 'merge' ? '合并只影响身份标识；不会合并任务范围、记忆或受众。合成操作，不写真实绑定。' : state.identityConfirm.type === 'split' ? '拆分恢复身份标识；已存在的记忆与任务范围不会被删除。' : '共享只改变受众可见性；不会把当前对象记忆复制到其他对象。') + '</p><div class="actions"><button type="button" class="primary" data-action="identity-confirm" data-object="' + esc(obj.id) + '">确认</button><button type="button" data-action="identity-cancel">取消</button></div></div>' : '';
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/objects">会话与对象</a> / ' + esc(obj.name),
        title: obj.name,
        lede: '对象详情展示范围、身份、上下文与关联数据。合成数据；不读取真实账号。',
        actions: '<a class="btn" href="#/objects">返回目录</a><a class="btn" href="#/run/activity">活动账本</a>'
      }) +
      flowBanner('scope') +
      scopeBanner() +
      '<div class="grid-2"><div class="stack">' +
        scopeCard +
        '<section class="card"><h2>身份与受众</h2><p>' + badge(state.identityMerged ? '身份已合并（合成）' : '单一身份', state.identityMerged ? 'warn' : '') + ' <span class="hint">当前身份组：' + esc(obj.identity) + (state.identityMerged ? ' + id-merge-01' : '') + '</span></p>' +
        '<dl class="facts compact"><div><dt>任务范围</dt><dd>' + (active ? '仅 ' + esc(obj.name) : '未限定到此对象') + '</dd></div><div><dt>身份</dt><dd>' + esc(obj.identity) + (state.identityMerged ? '，合成合并 id-merge-01' : '') + '</dd></div><div><dt>受众</dt><dd>' + (state.audienceShared ? '已共享到合成群 1024；记忆未复制' : '未共享') + '</dd></div><div><dt>上下文</dt><dd>' + obj.contexts.map(esc).join('；') + '</dd></div></dl>' +
        '<p class="notice info">合并身份不会自动合并任务范围、记忆或受众；受众共享也不会复制记忆。这是两层边界。</p>' +
        '<div class="actions"><button type="button" data-action="identity-merge-ask" data-object="' + esc(obj.id) + '">模拟合并身份</button>' + (state.identityMerged ? '<button type="button" data-action="identity-split-ask" data-object="' + esc(obj.id) + '">模拟拆分身份</button>' : '') + '<button type="button" data-action="identity-share-ask" data-object="' + esc(obj.id) + '">模拟共享受众</button><button type="button" class="btn" data-action="identity-bind-proposal" data-object="' + esc(obj.id) + '">直接绑定账号（提案）</button></div>' +
        (state.proposalNotice === 'identity-bind' ? '<div class="notice warn" data-testid="identity-proposal"><strong>提案，不可执行</strong><p>当前 server 没有“直接绑定/解绑账号”的写接口。原型不伪造开关，也不修改任何身份绑定；实际落地需要新增受审计的治理端点并重新确认范围。此处点击只展示说明。</p></div>' : '') +
        confirm +
        '</section>' +
        '<section class="card"><h2>最近活动（仅此对象）</h2><div class="rows">' + (scopedRecords.length ? scopedRecords.map(activityRow).join('') : '<p class="empty">暂无合成记录。</p>') + '</div><div class="actions"><button type="button" data-action="scope-open-activity" data-object="' + esc(obj.id) + '">在本范围查看全部活动</button></div></section>' +
      '</div><div class="stack">' +
        '<section class="card"><h3>对象事实</h3>' + factRows([
          ['对象 ID', '<code>' + esc(obj.id) + '</code>'],
          ['类型', objectKindLabel(obj.kind)],
          ['合成账号', esc(obj.handle)],
          ['首次出现', esc(obj.firstSeen)],
          ['备注', esc(obj.note)]
        ]) + '</section>' +
        '<section class="card"><h3>记忆（仅此范围）</h3><p class="hint">当前对象有 ' + memories.length + ' 条合成记忆。身份合并不会复制到其他对象。</p><a class="btn" href="#/objects/memory">打开对象记忆</a></section>' +
        '<section class="card"><h3>安全与边界</h3><p>这里没有真实账号绑定、Cookie 或 AI Key。直接绑定账号属于无接口提案；合并/共享只做合成状态演示。</p></section>' +
      '</div></div>' +
      '</div>';
  }

  function renderMemory() {
    var obj = scopedObject();
    if (!obj) {
      return '<div class="page">' +
        pageHead({ crumb: '<a href="#/run">运行</a> / <a href="#/objects">会话与对象</a> / 记忆', title: '对象记忆', lede: '先限定一个对象，才能查看或写入记忆。记忆不跨对象。' }) +
        flowBanner('scope') +
        '<div class="notice warn"><strong>尚未限定任务范围</strong><p>请从一个对象进入并选择“在本范围查看记忆”。下面的选择会同时限定范围。</p></div>' +
        '<div class="rows">' + OBJECTS.map(function (o) {
          return '<div class="row"><div class="row-main"><strong>' + esc(o.name) + '</strong> ' + badge(objectKindLabel(o.kind)) + '<small>' + esc(o.handle) + ' · ' + ((state.memories[o.id] || []).length) + ' 条合成记忆</small></div><div class="row-actions"><button type="button" data-action="choose-memory-scope" data-object="' + esc(o.id) + '">限定并查看记忆</button></div></div>';
        }).join('') + '</div>' +
        '</div>';
    }
    var memories = state.memories[obj.id] || [];
    var clearConfirm = state.memoryClear ? '<div class="confirm" data-testid="memory-clear-confirm"><strong>确认清空「' + esc(obj.name) + '」的全部 ' + memories.length + ' 条记忆？</strong><p>这是危险操作，只影响当前对象范围；撤销需要重新添加。合成操作，不写真实记忆库。</p><div class="actions"><button type="button" class="danger" data-action="memory-clear-confirm">确认清空全部记忆</button><button type="button" data-action="memory-clear-cancel">取消</button></div></div>' : '';
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / <a href="#/objects">会话与对象</a> / <a href="#/objects/' + (obj.kind === 'group' ? 'group/' : 'person/') + esc(obj.id) + '">' + esc(obj.name) + '</a> / 记忆',
        title: '对象记忆',
        lede: '记忆操作只作用于当前对象范围。身份合并、受众共享和切换对象都不会复制记忆。',
        actions: '<a class="btn" href="#/objects/' + (obj.kind === 'group' ? 'group/' : 'person/') + esc(obj.id) + '">返回对象</a><button type="button" class="danger" data-action="memory-clear-ask"' + (memories.length ? '' : ' disabled') + '>清空当前范围记忆</button>'
      }) +
      flowBanner('scope') +
      scopeBanner() +
      (state.memoryError ? '<div class="notice err">' + esc(state.memoryError) + '</div>' : '') +
      clearConfirm +
      '<div class="grid-2"><div>' +
        '<div class="toolbar"><h2>「' + esc(obj.name) + '」的记忆</h2>' + badge(memories.length + ' 条 · 合成', 'synth') + '</div>' +
        (memories.length ? '<div class="rows">' + memories.map(function (m) {
          var confirming = state.memoryDelete === m.id ? '<div class="confirm" style="margin:10px 0"><strong>确认删除这条记忆？</strong><p>' + esc(m.content) + '</p><div class="actions"><button type="button" class="danger" data-action="memory-delete-confirm" data-memory="' + esc(m.id) + '">确认删除</button><button type="button" data-action="memory-delete-cancel">取消</button></div></div>' : '';
          return '<div class="row"><div class="row-main"><strong>' + esc(m.content) + '</strong><small>' + esc(m.type) + ' · 更新于 ' + esc(m.updated) + ' · 范围仅 ' + esc(obj.name) + '</small>' + confirming + '</div><div class="row-actions"><button type="button" class="quiet small" data-action="memory-delete-ask" data-memory="' + esc(m.id) + '">删除</button></div></div>';
        }).join('') + '</div>' : emptyBlock('当前对象范围还没有记忆。')) +
        '<section class="card" style="margin-top:20px"><h3>新增记忆</h3><form id="memory-form" class="form narrow">' +
          '<div class="field"><label for="memory-content">内容 <span class="required">*</span></label><textarea id="memory-content" placeholder="只记录当前对象明确表达或可核实的事实。"></textarea><small>至少 2 个字；原型只存在内存。</small></div>' +
          '<div class="field"><label for="memory-type">类型</label><select id="memory-type"><option>事实</option><option>偏好</option><option>边界</option></select></div>' +
          '<div class="form-actions"><button type="button" class="primary" data-action="memory-add">添加到此对象范围</button></div>' +
        '</form></section>' +
      '</div><div class="stack">' +
        '<section class="card"><h3>范围边界</h3><p>当前范围：<strong>' + esc(obj.name) + '</strong> <code>' + esc(obj.id) + '</code>。切换对象需要回到对象目录重新限定；不同对象的记忆互不可见。</p><p class="hint">这里不会读取真实 SQLite 记忆库，也不会写入 data/。</p></section>' +
        '<section class="card"><h3>危险操作</h3><p>单条删除与清空都有显式确认；清空只清空当前对象范围，不会清空其他对象。</p></section>' +
      '</div></div>' +
      '</div>';
  }

  function robotTabs(purpose) {
    return '<nav class="editor-tabs" aria-label="机器人配置用途">' + PURPOSE_ORDER.map(function (p) {
      var count = purposeDirtyKeys(p).length;
      return '<a href="#/robot/' + p + '"' + (purpose === p ? ' aria-current="page"' : '') + '>' + esc(PURPOSE_LABELS[p]) + (count ? ' · ' + count : '') + '</a>';
    }).join('') + '<a href="#/robot/review"' + (purpose === null ? ' aria-current="page"' : '') + '>核对全部</a></nav>';
  }

  function purposeOfKey(key) {
    if (key === 'aiApiKey') return 'model';
    for (var i = 0; i < PURPOSE_ORDER.length; i++) {
      var p = PURPOSE_ORDER[i];
      if (PURPOSE_DEFS[p].some(function (f) { return f.key === key; })) return p;
    }
    return null;
  }

  function renderRobot() {
    var dirty = dirtyRobotKeys();
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / 机器人',
        title: '机器人',
        lede: '四个用途共用一个配置草稿。页面之间切换不会丢失草稿；保存时会检查版本冲突，秘密永不回显。',
        actions: '<a class="btn primary" href="#/robot/review">核对未提交变更' + (dirty.length ? '（' + dirty.length + '）' : '') + '</a>'
      }) +
      flowBanner('config') +
      '<div class="grid-3">' + PURPOSE_ORDER.map(function (p) {
        var count = purposeDirtyKeys(p).length;
        return '<section class="card"><div class="panel-head"><div><span class="eyebrow">配置用途</span><h3>' + esc(PURPOSE_LABELS[p]) + '</h3></div>' + (count ? badge(count + ' 项未提交', 'warn') : badge('已同步', 'ok')) + '</div><p class="hint">' + esc({
          persona: '人格名称、表达基调、边界与首次问候。',
          model: '服务商、模型、思考强度与秘密的显式处理。',
          interaction: '回复长度、主动问候、安静时段与群内策略。',
          space: '空间发布默认动作与评论策略；不执行真实发布。'
        }[p]) + '</p><a class="btn" href="#/robot/' + p + '">打开' + esc(PURPOSE_LABELS[p]) + '配置</a></section>';
      }).join('') + '</div>' +
      '<div class="grid-2" style="margin-top:20px"><div class="stack">' +
        '<section class="card"><h2>配置状态</h2>' + factRows([
          ['当前版本', '<code>v' + state.robot.version + '</code>'],
          ['未提交变更', dirty.length ? dirty.map(function (k) { return esc(FIELD_LABELS[k] || k); }).join('、') : '无'],
          ['秘密状态', state.robot.secretMode === 'new' ? '将写入新秘密（不回显）' : '保持不变；不会读取或显示旧秘密'],
          ['上次保存（合成）', state.robot.lastSaved ? esc(state.robot.lastSaved.at) + ' · v' + state.robot.lastSaved.version : '本次原型中尚未保存'],
          ['生效状态', '保存不等于生效；真实服务需要重启后才加载新配置']
        ]) + '<p class="notice info">草稿只存在本页内存，不写 localStorage/sessionStorage；刷新页面会丢失。秘密值不会出现在核对、冲突表或提示里。</p></section>' +
        '<section class="card"><h3>保存流程</h3><ol class="stack-tight" style="padding-left:22px"><li>在四个用途页修改，草稿跨页保留。</li><li>到核对页确认变更。</li><li>模拟保存会返回 409，并刷新服务端版本。</li><li>逐字段选择我的草稿或最新服务端；秘密单独选择。</li><li>写入已解决字段，不覆盖服务端无关更新。</li></ol><a class="btn primary" href="#/robot/review">去核对</a></section>' +
      '</div><div class="stack">' +
        '<section class="card"><h3>当前生效人格（合成快照）</h3>' + factRows([
          ['人格', esc(state.robot.baseline.personaName) + ' <span class="badge synth">合成</span>'],
          ['来源', 'fallback · 默认汐'],
          ['用户偏好', '2 条（来源：本人明确表达）'],
          ['边界', '1 条（不替用户做承诺）'],
          ['快照说明', '按轮生成；不在本原型中真实加载']
        ]) + '</section>' +
        '<section class="card"><h3>模型路由</h3><p>本原型不调用任何模型，也不保证子代理或主会话使用 Flash max；该路由在此环境为 unknown。配置页只展示选项，不发起请求。</p></section>' +
      '</div></div>' +
      '</div>';
  }

  function robotField(field, value) {
    var id = 'rf-' + field.key;
    if (field.type === 'checkbox') {
      return '<label class="inline-check"><input type="checkbox" id="' + id + '" data-draft-key="' + esc(field.key) + '"' + (value ? ' checked' : '') + '><span>' + esc(field.label) + (field.hint ? '<small>' + esc(field.hint) + '</small>' : '') + '</span></label>';
    }
    var input;
    if (field.type === 'textarea') {
      input = '<textarea id="' + id + '" data-draft-key="' + esc(field.key) + '">' + esc(value) + '</textarea>';
    } else if (field.type === 'select') {
      input = '<select id="' + id + '" data-draft-key="' + esc(field.key) + '">' + field.options.map(function (opt) {
        return '<option value="' + esc(opt[0]) + '"' + (String(value) === String(opt[0]) ? ' selected' : '') + '>' + esc(opt[1]) + '</option>';
      }).join('') + '</select>';
    } else {
      input = '<input id="' + id + '" type="' + esc(field.type === 'number' ? 'number' : 'text') + '" data-draft-key="' + esc(field.key) + '" value="' + esc(value) + '"' + (field.min ? ' min="' + field.min + '"' : '') + (field.max ? ' max="' + field.max + '"' : '') + '>';
    }
    return '<div class="field"><label for="' + id + '">' + esc(field.label) + (field.required ? ' <span class="required">*</span>' : '') + '</label>' + input + (field.hint ? '<small>' + esc(field.hint) + '</small>' : '') + '</div>';
  }

  function renderSecretBlock() {
    var newMode = state.robot.secretMode === 'new';
    return '<fieldset class="card" style="margin:0"><legend><strong>AI 密钥</strong></legend><p class="hint">服务端从不回显旧秘密。这里只允许显式选择“不修改”或“写入新秘密”；新秘密只存在本页内存，不进入 URL、导出或本地存储。</p>' +
      '<label class="inline-check"><input type="radio" name="secret-mode" value="keep" data-secret-mode="keep"' + (!newMode ? ' checked' : '') + '><span>不修改秘密 <small>保持服务端现有值；原型不知道也不显示它。</small></span></label>' +
      '<label class="inline-check"><input type="radio" name="secret-mode" value="new" data-secret-mode="new"' + (newMode ? ' checked' : '') + '><span>写入新秘密 <small>需要在此页显式填写；保存冲突时还要再次逐项确认。</small></span></label>' +
      (newMode ? '<div class="field"><label for="rf-secret">新秘密 <span class="required">*</span></label><input id="rf-secret" type="password" autocomplete="new-password" data-secret-value placeholder="' + (state.robot.secretValue ? '已暂存新秘密（不回显，重新输入可替换）' : '至少 8 个字符') + '"><small>原型只在内存中保存；不会显示回显，也不会写入任何存储。' + (state.robot.secretValue ? ' 当前已暂存新值。' : '') + '</small></div>' : '') +
      '<p class="hint">秘密状态：' + (newMode ? (state.robot.secretValue ? '已暂存新值（不回显）' : '已选择写入新秘密，但尚未填写') : '不修改；服务端值不回显') + '</p></fieldset>';
  }

  function renderRobotEditor(purpose) {
    if (PURPOSE_ORDER.indexOf(purpose) === -1) purpose = 'persona';
    var defs = PURPOSE_DEFS[purpose];
    var count = purposeDirtyKeys(purpose).length;
    var discard = state.robot.discardConfirm === purpose ? '<div class="confirm"><strong>确认放弃「' + esc(PURPOSE_LABELS[purpose]) + '」页的未提交修改？</strong><p>只恢复此用途到最近一次已保存的合成基线；其他用途的草稿保留。</p><div class="actions"><button type="button" class="danger" data-action="discard-purpose-confirm" data-purpose="' + esc(purpose) + '">确认放弃此页修改</button><button type="button" data-action="discard-purpose-cancel">取消</button></div></div>' : '';
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / <a href="#/robot">机器人</a> / ' + esc(PURPOSE_LABELS[purpose]),
        title: PURPOSE_LABELS[purpose] + '配置',
        lede: '四个用途共用同一草稿。输入会即时保存在本页内存，切到其他用途再回来仍在；刷新页面会丢失。',
        actions: '<a class="btn primary" href="#/robot/review">核对全部变更' + (dirtyRobotKeys().length ? '（' + dirtyRobotKeys().length + '）' : '') + '</a><button type="button" data-action="discard-purpose-ask" data-purpose="' + esc(purpose) + '"' + (count ? '' : ' disabled') + '>放弃此页修改</button>'
      }) +
      flowBanner('config') +
      robotTabs(purpose) +
      (state.robot.saveError ? '<div class="notice err">' + esc(state.robot.saveError) + '</div>' : '') +
      discard +
      '<div class="grid-2"><div>' +
        '<form class="form" data-purpose-form="' + esc(purpose) + '">' + defs.map(function (f) {
          return robotField(f, state.robot.draft[f.key]);
        }).join('') +
        (purpose === 'model' ? renderSecretBlock() : '') +
        '</form>' +
        '<div class="notice info"><strong>此页草稿状态</strong><p>' + (count ? '有 ' + count + ' 项未提交变更（含秘密状态）。' : '与最近保存的合成基线一致。') + ' 修改不会立即保存或生效。</p></div>' +
      '</div><div class="stack">' +
        '<section class="card"><h3>此用途的变更</h3>' + (count ? '<ul class="stack-tight">' + purposeDirtyKeys(purpose).map(function (k) {
          return '<li><strong>' + esc(FIELD_LABELS[k] || k) + '</strong>：' + esc(robotValueLabel(k, k === 'aiApiKey' ? true : state.robot.draft[k])) + '</li>';
        }).join('') + '</ul>' : '<p class="hint">暂无未提交变更。</p>') + '<p class="hint">切换用途不会丢弃草稿；只有显式“放弃此页修改”会恢复此用途。</p></section>' +
        '<section class="card"><h3>保存与生效</h3><p>保存配置需要到核对页。保存是合成写入，不会重启服务，也不会改变真实模型路由；保存后仍需重启才可能加载。</p><a class="btn" href="#/robot/review">核对并保存</a></section>' +
      '</div></div>' +
      '</div>';
  }

  function conflictChoiceComplete() {
    var c = state.robot.conflict;
    if (!c) return false;
    var fieldsOk = c.fields.every(function (k) { return !!state.robot.conflictChoices[k]; });
    var secretOk = true;
    if (state.robot.secretMode === 'new') secretOk = !!state.robot.conflictChoices.aiApiKey;
    return fieldsOk && secretOk;
  }

  function renderConflict() {
    var c = state.robot.conflict;
    if (!c) return '';
    var rows = c.fields.map(function (k) {
      var choice = state.robot.conflictChoices[k];
      return '<tr data-conflict-field="' + esc(k) + '"><td><strong>' + esc(FIELD_LABELS[k] || k) + '</strong></td><td>' + esc(robotValueLabel(k, state.robot.draft[k])) + '</td><td>' + esc(robotValueLabel(k, c.serverValues[k])) + '</td><td><div class="conflict-choice"><label><input type="radio" name="conflict-' + esc(k) + '" data-conflict-key="' + esc(k) + '" value="mine"' + (choice === 'mine' ? ' checked' : '') + '> 用我的草稿</label><label><input type="radio" name="conflict-' + esc(k) + '" data-conflict-key="' + esc(k) + '" value="server"' + (choice === 'server' ? ' checked' : '') + '> 用最新服务端</label></div></td></tr>';
    }).join('');
    var secretRow = '';
    if (state.robot.secretMode === 'new') {
      var secChoice = state.robot.conflictChoices.aiApiKey;
      secretRow = '<tr data-conflict-field="aiApiKey"><td><strong>AI 密钥</strong></td><td>将写入新秘密（值不回显）</td><td>服务端秘密已变化；值永不回显</td><td><div class="conflict-choice"><label><input type="radio" name="conflict-aiApiKey" data-conflict-key="aiApiKey" value="new"' + (secChoice === 'new' ? ' checked' : '') + '> 确认写入新秘密</label><label><input type="radio" name="conflict-aiApiKey" data-conflict-key="aiApiKey" value="keep"' + (secChoice === 'keep' ? ' checked' : '') + '> 不修改秘密</label></div></td></tr>';
    }
    var preserved = c.serverUnrelated.map(function (k) { return FIELD_LABELS[k] || k; }).join('、');
    return '<section class="card" data-testid="robot-conflict"><div class="panel-head"><div><h2>配置版本冲突（409）</h2><p class="hint">已刷新到服务端 v' + c.serverVersion + '。未写入任何字段，未覆盖服务端更新。</p></div>' + badge('VERSION_CONFLICT', 'err') + '</div>' +
      '<div class="notice err"><strong>保存被拒绝：expectedVersion 已过期。</strong><p>请逐字段选择。秘密必须显式选择“写入新秘密”或“不修改”；服务端永不回显旧值。</p></div>' +
      (c.fields.length ? '<div class="table-wrap"><table><thead><tr><th>字段</th><th>我的草稿</th><th>最新服务端</th><th>选择</th></tr></thead><tbody>' + rows + secretRow + '</tbody></table></div>' : (secretRow ? '<div class="table-wrap"><table><thead><tr><th>字段</th><th>我的草稿</th><th>最新服务端</th><th>选择</th></tr></thead><tbody>' + secretRow + '</tbody></table></div>' : '<p class="notice warn">服务端版本已变化，但没有字段级重叠；请基于 v' + c.serverVersion + ' 重新确认。</p>')) +
      (preserved ? '<p class="hint">以下服务端并行更新未被你修改，将原样保留：' + esc(preserved) + '。' + (state.robot.secretMode === 'new' ? ' 秘密变化不会自动沿用。' : '') + '</p>' : '') +
      '<div class="actions"><button type="button" id="resolve-conflict" class="primary" data-action="resolve-conflict"' + (conflictChoiceComplete() ? '' : ' disabled') + '>写入已解决字段</button><button type="button" data-action="cancel-conflict">取消本次保存，返回编辑</button></div>' +
      '</section>';
  }

  function renderRobotReview() {
    var dirty = dirtyRobotKeys();
    var saved = state.robot.lastSaved;
    var discard = state.robot.discardConfirm === 'all' ? '<div class="confirm"><strong>确认放弃全部未提交变更？</strong><p>所有用途的草稿将恢复到最近保存的合成基线。这个操作不会写服务端。</p><div class="actions"><button type="button" class="danger" data-action="discard-all-confirm">确认放弃全部</button><button type="button" data-action="discard-purpose-cancel">取消</button></div></div>' : '';
    var savedNotice = '';
    if (saved) {
      savedNotice = '<div class="notice ok" data-testid="robot-saved"><strong>已写入 v' + saved.version + '（原型模拟）</strong><p>应用字段：' + esc(saved.applied.join('、') || '无') + '。' + (saved.preserved.length ? '保留了服务端无关更新：' + esc(saved.preserved.join('、')) + '。' : '没有服务端无关更新。') + ' 秘密：' + (saved.secretApplied ? '已按显式选择更新（不回显）。' : '未修改。') + '</p><p class="hint">保存不等于生效；原型没有重启服务，也没有调用模型。</p></div>';
    }
    var list = dirty.filter(function (k) { return k !== 'aiApiKey'; }).map(function (k) {
      var p = purposeOfKey(k);
      return '<div class="change-item"><div class="change-main"><strong>' + esc(FIELD_LABELS[k] || k) + '</strong> <span class="badge">' + esc(PURPOSE_LABELS[p] || '其他') + '</span><small>我的草稿</small><span class="change-value">' + esc(robotValueLabel(k, state.robot.draft[k])) + '</span></div><a class="btn small" href="#/robot/' + p + '">编辑</a></div>';
    }).join('');
    if (dirty.indexOf('aiApiKey') !== -1) {
      list += '<div class="change-item"><div class="change-main"><strong>AI 密钥</strong> <span class="badge">模型</span><small>秘密</small><span class="change-value">' + esc(robotValueLabel('aiApiKey', true)) + '</span></div><a class="btn small" href="#/robot/model">编辑</a></div>';
    }
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / <a href="#/robot">机器人</a> / 核对变更',
        title: '核对变更',
        lede: '核对四个用途的跨页草稿。保存会模拟 409 版本冲突；只有逐字段解决后才能写入。',
        actions: '<a class="btn" href="#/robot">返回机器人</a><button type="button" data-action="discard-all-ask"' + (dirty.length ? '' : ' disabled') + '>放弃全部变更</button>'
      }) +
      flowBanner('config') +
      savedNotice +
      (state.robot.saveError ? '<div class="notice err"><strong>保存未完成</strong><p>' + esc(state.robot.saveError) + '</p></div>' : '') +
      discard +
      (state.robot.conflict ? renderConflict() : '<section class="card" data-testid="robot-review"><div class="panel-head"><div><h2>待提交变更</h2><p class="hint">' + (dirty.length ? '共 ' + dirty.length + ' 项；草稿跨页保留。' : '没有未提交变更。') + '</p></div>' + badge('基线 v' + state.robot.version) + '</div>' +
        (dirty.length ? '<div class="change-list">' + list + '</div>' : emptyBlock('没有待提交变更。可以回到四个用途页继续编辑。')) +
        '<div class="actions"><button type="button" id="robot-save" class="primary" data-action="robot-save"' + (dirty.length ? '' : ' disabled') + '>模拟保存并检查版本</button><a class="btn" href="#/robot/persona">继续编辑</a></div>' +
        '<p class="notice info"><strong>保存会先检查版本。</strong> 本原型的第一次保存会模拟 409，并刷新服务端版本；不会覆盖，也不会自动重试。</p></section>') +
      '<div class="grid-2" style="margin-top:18px"><section class="card"><h3>秘密规则</h3><p>旧秘密永远不回显。选择“写入新秘密”必须填写；冲突时再次显式选择。秘密不进入 localStorage、URL、导出或本页文本。</p></section><section class="card"><h3>保存 ≠ 生效</h3><p>即使合成保存成功，也不代表服务已加载；真实运行需要维护窗口重启。原型不重启、不推送、不调用模型。</p></section></div>' +
      '</div>';
  }

  function dateStamp() {
    var d = new Date();
    function two(n) { return String(n).padStart(2, '0'); }
    return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes());
  }

  function tagsFrom(text) {
    return String(text || '').split(/[,，\s]+/).map(function (t) { return t.trim(); }).filter(Boolean);
  }

  function stickerArt(s, big) {
    return '<div class="thumb ' + esc(s.thumb || 'd') + '"' + (big ? ' style="height:190px;font-size:44px"' : '') + ' aria-hidden="true">' + esc(s.category || '素材') + '</div>';
  }

  function renderStickerPanel() {
    var s = state.sticker;
    var q = s.query || '';
    var shown = state.stickers.filter(function (item) {
      if (!q) return true;
      var hay = (item.name + ' ' + item.summary + ' ' + item.tags.join(' ')).toLowerCase();
      return hay.indexOf(q.toLowerCase()) !== -1;
    });
    var cards = shown.map(function (item) {
      var edit = s.editId === item.id ? '<div class="field"><label for="sticker-edit-tags">标签（逗号分隔）</label><input id="sticker-edit-tags" data-sticker-edit-tags value="' + esc(s.editTags) + '"><div class="actions"><button type="button" class="primary small" data-action="sticker-edit-save" data-sticker="' + esc(item.id) + '">保存标签</button><button type="button" class="small" data-action="sticker-edit-cancel">取消</button></div></div>' : '';
      var del = s.deleteId === item.id ? '<div class="confirm"><strong>确认从合成素材库删除？</strong><p>只删除本页原型中的条目，不触碰真实表情库或二进制。</p><div class="actions"><button type="button" class="danger small" data-action="sticker-delete-confirm" data-sticker="' + esc(item.id) + '">确认删除</button><button type="button" class="small" data-action="sticker-delete-cancel">取消</button></div></div>' : '';
      return '<div class="sticker" data-sticker-card="' + esc(item.id) + '">' + stickerArt(item) +
        '<div><strong>' + esc(item.summary) + '</strong><br><small>' + esc(item.name) + ' · ' + esc(item.category) + '</small></div>' +
        '<div class="tags">' + item.tags.map(function (t) { return '<span class="tag">' + esc(t) + '</span>'; }).join('') + '</div>' + edit + del +
        '<div class="actions"><button type="button" class="quiet small" data-action="sticker-view" data-sticker="' + esc(item.id) + '">查看合成原图</button><button type="button" class="quiet small" data-action="sticker-edit-ask" data-sticker="' + esc(item.id) + '">编辑标签</button><button type="button" class="quiet small" data-action="sticker-delete-ask" data-sticker="' + esc(item.id) + '">删除</button></div></div>';
    }).join('');
    var view = s.viewId ? (function () {
      var v = state.stickers.filter(function (x) { return x.id === s.viewId; })[0];
      return v ? '<div class="notice info" data-testid="sticker-view"><strong>合成原图：' + esc(v.summary) + '</strong><div style="max-width:420px;margin:10px 0">' + stickerArt(v, true) + '</div><p>' + esc(v.name) + ' · 标签 ' + esc(v.tags.join('、')) + ' · 原型没有真实图片文件，此图由 CSS 合成。</p><button type="button" data-action="sticker-view-close">关闭预览</button></div>' : '';
    })() : '';
    return '<section class="card" id="sticker-panel" data-testid="sticker-panel"><div class="panel-head"><div><span class="eyebrow">低频操作</span><h2>素材库</h2><p class="hint">查询、上传、编辑标签、删除均为合成交互；不读取真实表情库，也不上传二进制。</p></div>' + badge('合成素材', 'synth') + '</div>' +
      (s.notice ? '<div class="notice ok">' + esc(s.notice) + '</div>' : '') +
      (s.error ? '<div class="notice err">' + esc(s.error) + '</div>' : '') +
      '<div class="toolbar"><div class="field" style="margin:0;min-width:220px"><label for="sticker-query">搜索素材</label><input id="sticker-query" data-sticker-query value="' + esc(q) + '" placeholder="名称、摘要或标签"></div><span class="hint">' + shown.length + ' / ' + state.stickers.length + ' 个合成素材</span></div>' +
      view +
      '<div class="sticker-grid">' + (cards || '<p class="empty">没有匹配的合成素材。</p>') + '</div>' +
      '<details class="details" style="margin-top:16px"' + (s.upload.fileName || s.error ? ' open' : '') + '><summary>上传新素材（合成）</summary><div class="form" style="margin-top:12px">' +
        '<div class="form-row"><div class="field"><label for="sticker-file">图片文件 <small>仅记录本地文件名，不读取内容</small></label><input id="sticker-file" type="file" accept="image/png,image/jpeg" data-sticker-file></div><button type="button" class="btn" data-action="sticker-file-demo">使用合成文件</button></div>' +
        '<p class="hint">已选择：' + esc(s.upload.fileName || '（还没有）') + '</p>' +
        '<div class="field"><label for="sticker-summary">摘要 <span class="required">*</span></label><input id="sticker-summary" data-sticker-upload="summary" value="' + esc(s.upload.summary) + '" placeholder="例如：思考中的合成表情"></div>' +
        '<div class="form-row"><div class="field"><label for="sticker-tags">标签 <span class="required">*</span></label><input id="sticker-tags" data-sticker-upload="tags" value="' + esc(s.upload.tags) + '" placeholder="至少一个，用逗号分隔"></div><div class="field"><label for="sticker-category">分类</label><select id="sticker-category" data-sticker-upload="category"><option value="日常"' + (s.upload.category === '日常' ? ' selected' : '') + '>日常</option><option value="场景"' + (s.upload.category === '场景' ? ' selected' : '') + '>场景</option><option value="动作"' + (s.upload.category === '动作' ? ' selected' : '') + '>动作</option></select></div></div>' +
        '<div class="actions"><button type="button" class="primary" data-action="sticker-upload">加入合成素材库</button></div>' +
        '<p class="hint">真实服务接口需要 fileName、base64 data、summary、至少一个 tag 与 category；本原型只生成计数与条目，不构造 base64，不发请求。</p>' +
      '</div></details>' +
      '</section>';
  }

  function renderQzonePanel() {
    var q = state.qzone;
    var rights = [['1', '公开 · 1'], ['4', '好友 · 4'], ['16', '空间 · 16'], ['64', '限定 · 64'], ['128', '仅自己 · 128']];
    var login = q.loggedIn ? '<div class="status-line">' + dot('ok') + '<strong>合成登录态已建立</strong> ' + badge('内存 only', 'synth') + '</div><p class="hint">没有调用 OneBot get_cookies，没有读取或保存 Cookie；刷新即清除。</p><button type="button" class="quiet" data-action="qzone-logout">退出合成登录态</button>' :
      '<p>空间操作需要登录态。原型只模拟“已登录/未登录”，不会连接 user.qzone.qq.com，也不会读取真实登录态。</p><button type="button" class="primary" data-action="qzone-login">模拟登录（不读 Cookie）</button>';
    var publishDisabled = !q.loggedIn || q.publishStage === 'submitted';
    return '<section class="card" id="qzone-panel" data-testid="qzone-panel"><div class="panel-head"><div><span class="eyebrow">低频操作</span><h2>空间发布</h2><p class="hint">登录、发布、评论状态与结果轮询都只在本页模拟；不发起网络请求。</p></div>' + badge('未连接空间', 'synth') + '</div>' +
      (q.error ? '<div class="notice err">' + esc(q.error) + '</div>' : '') +
      login +
      (q.published.length ? '<div class="notice ok" data-testid="qzone-published"><strong>合成发布记录</strong><p>最近：' + esc(q.published[q.published.length - 1].text) + ' · ' + esc(q.published[q.published.length - 1].at) + ' · ' + esc(q.published[q.published.length - 1].status) + '</p><p class="hint">' + esc(q.publishMessage) + '</p></div>' : '') +
      '<div class="form" style="margin-top:12px;opacity:' + (q.loggedIn ? '1' : '.65') + '">' +
        '<div class="field"><label for="qzone-text">正文 <span class="required">*</span></label><textarea id="qzone-text" data-qzone-text placeholder="合成正文；不会被发送。">' + esc(q.text) + '</textarea></div>' +
        '<div class="field"><label>权限位（原型标签）</label><div class="tags">' + rights.map(function (r) {
          return '<label class="inline-check"><input type="checkbox" data-qzone-right value="' + r[0] + '"' + (q.rights.indexOf(r[0]) !== -1 ? ' checked' : '') + '><span>' + esc(r[1]) + '</span></label>';
        }).join('') + '</div><small>真实接口只接受 1/4/16/64/128 的位组合；标签为原型说明，不声称语义完整。</small></div>' +
        '<label class="inline-check"><input type="checkbox" data-qzone-image' + (q.image ? ' checked' : '') + '><span>附带一张合成图片 <small>仅记录意图，不上传。</small></span></label>' +
        '<div class="actions"><button type="button" class="primary" data-action="qzone-publish"' + (publishDisabled ? ' disabled' : '') + '>模拟提交发布</button><button type="button" data-action="qzone-check-comments">检查评论状态</button></div>' +
        '<p class="hint">发布提交是“结果未知”的合成记录，不显示为真实成功；没有服务端回执。</p>' +
      '</div>' +
      '<div class="grid-2" style="margin-top:14px"><div class="card" style="box-shadow:none"><h3>结果轮询</h3><p class="hint">模拟 poll：列出合成审核结果，不读取真实空间。</p><div class="actions"><button type="button" data-action="qzone-poll"' + (q.loggedIn ? '' : ' disabled') + '>轮询合成结果</button></div>' +
        (q.pollStage === 'checking' ? '<p class="notice warn">正在轮询（合成）…</p>' : '') +
        (q.pollResults.length ? '<div class="timeline" data-testid="qzone-poll">' + q.pollResults.map(function (p) { return '<div><strong>' + esc(p.title) + '</strong><br><small>' + esc(p.detail) + ' · ' + esc(p.at) + '</small></div>'; }).join('') + '</div>' : '<p class="hint">还没有合成轮询结果。</p>') + '</div>' +
        '<div class="card" style="box-shadow:none"><h3>评论状态</h3><p>' + badge(q.commentStatus, q.commentStatus.indexOf('不可') !== -1 ? 'warn' : '') + '</p><p class="hint">' + (q.checkNote || '尚未检查。真实 feed/评论读取能力可能不可用，原型不假装已有评论。') + '</p><p class="hint">Cookie/登录态永不写入 data/、日志、导出或 Web 状态；本原型也不读取它们。</p></div></div>' +
      '</section>';
  }

  function renderExtensionsPanel() {
    var defs = [
      { id: 'proactive', name: '主动问候', detail: '在安静时段之后发起低频问候；默认关闭。' },
      { id: 'image', name: '图片理解', detail: '对入站图片做可选理解；会涉及额外费用与隐私边界。' }
    ];
    var e = state.extensions;
    return '<section class="card" id="extensions-panel" data-testid="extensions-panel"><div class="panel-head"><div><span class="eyebrow">低频操作</span><h2>扩展</h2><p class="hint">独立交互演示。当前原型未验证扩展写接口，不会改变真实运行实例。</p></div>' + badge('演示面板', 'synth') + '</div>' +
      (e.notice ? '<div class="notice info">' + esc(e.notice) + '</div>' : '') +
      '<div class="rows">' + defs.map(function (d) {
        var on = !!e.enabled[d.id];
        var confirm = e.pendingEnable === d.id ? '<div class="confirm"><strong>开启「' + esc(d.name) + '」？</strong><p>此操作只在原型内存生效；不会写真实配置，也不会启用后台行为。</p><div class="actions"><button type="button" class="primary" data-action="extension-enable-confirm" data-extension="' + esc(d.id) + '">确认开启（演示）</button><button type="button" data-action="extension-cancel">取消</button></div></div>' : '';
        return '<div class="row"><div class="row-main"><strong>' + esc(d.name) + '</strong> ' + badge(on ? '已开启（演示）' : '已关闭', on ? 'ok' : 'muted') + '<small>' + esc(d.detail) + '</small>' + confirm + '</div><div class="row-actions">' + (on ? '<button type="button" data-action="extension-disable" data-extension="' + esc(d.id) + '">关闭</button>' : '<button type="button" data-action="extension-enable-ask" data-extension="' + esc(d.id) + '">开启（需确认）</button>') + '</div></div>';
      }).join('') + '</div></section>';
  }

  function renderMaintenance() {
    var running = runningCount();
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / 维护',
        title: '维护',
        lede: '诊断、调试、备份与低频素材操作都在这里。所有状态为合成；本原型不连接服务、不重启、不写磁盘。',
        actions: '<a class="btn" href="#/maintenance/diagnostics">诊断</a><a class="btn" href="#/maintenance/debug">调试</a><a class="btn" href="#/maintenance/backup">备份</a>'
      }) +
      '<div class="grid-3"><section class="card"><span class="eyebrow">运行时</span><h3>' + (running ? '运行中 · ' + running + ' 个连接' : '未运行') + '</h3><p class="hint">合成状态，不代表真实进程。</p><a href="#/maintenance/diagnostics">打开诊断</a></section><section class="card"><span class="eyebrow">调试</span><h3>' + (state.debug.active ? '覆盖层开启' : '调试关闭') + '</h3><p class="hint">内存 overlay；重启即关闭。</p><a href="#/maintenance/debug">打开调试</a></section><section class="card"><span class="eyebrow">备份</span><h3>' + state.backups.length + ' 个合成备份</h3><p class="hint">校验不等于恢复；原型不切换数据根。</p><a href="#/maintenance/backup">打开备份</a></section></div>' +
      '<div class="stack" style="margin-top:20px">' + renderStickerPanel() + renderQzonePanel() + renderExtensionsPanel() + '</div>' +
      '<p class="offline-note">低频操作是独立演示面板：不读取真实素材、不登录空间、不启用扩展。若真实服务缺少对应写接口，UI 不会把演示当成已执行。</p>' +
      '</div>';
  }

  function renderDiagnostics() {
    var d = state.diagnostics;
    var reconnect = {
      idle: '<p class="hint">尚未重连。重连只重新建立传输，不会重放 unknown 消息，也不会补发。</p>',
      checking: '<p class="notice warn">重连进行中（合成）…</p>',
      ok: '<div class="notice ok" data-testid="reconnect-result"><strong>合成重连完成</strong><p>' + esc(d.reconnectNote) + '</p></div>'
    }[d.reconnect] || '';
    function listBlock(kind, title, note) {
      var entries = d.lists[kind];
      return '<section class="card"><div class="panel-head"><div><h3>' + esc(title) + '</h3><p class="hint">' + esc(note) + '</p></div>' + badge(entries.length + ' 条', 'synth') + '</div>' +
        (entries.length ? '<div class="rows">' + entries.map(function (entry) {
          var asking = d.listDelete === kind + '|' + entry;
          return '<div class="row"><div class="row-main"><strong><code>' + esc(entry) + '</code></strong>' + (asking ? '<div class="confirm"><strong>从合成名单移除？</strong><p>这是治理写操作演示；不会修改真实名单。</p><div class="actions"><button type="button" class="danger small" data-action="list-delete-confirm" data-list-kind="' + esc(kind) + '" data-list-entry="' + esc(entry) + '">确认移除</button><button type="button" class="small" data-action="list-delete-cancel">取消</button></div></div>' : '') + '</div><div class="row-actions"><button type="button" class="quiet small" data-action="list-delete-ask" data-list-kind="' + esc(kind) + '" data-list-entry="' + esc(entry) + '">移除</button></div></div>';
        }).join('') + '</div>' : '<p class="empty">暂无条目。</p>') +
        '<div class="field" style="margin-top:12px"><label for="' + (kind === 'allow' ? 'allow-entry' : 'deny-entry') + '">新增 ' + esc(kind === 'allow' ? '允许' : '拒绝') + ' 条目</label><input id="' + (kind === 'allow' ? 'allow-entry' : 'deny-entry') + '" data-list-input="' + esc(kind) + '" placeholder="user:10001 或 group:1024"></div><button type="button" data-action="list-add" data-list-kind="' + esc(kind) + '">加入合成名单</button></section>';
    }
    var routes = ROUTE_CATALOG.map(function (r) {
      return '<tr><td><span class="route-chip">' + esc(r.cls) + '</span></td><td><a href="' + esc(r.hash) + '">' + esc(r.name) + '</a></td><td>' + esc(r.hash) + '</td><td>' + badge('原型可打开', 'ok') + '</td></tr>';
    }).join('');
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / <a href="#/maintenance">维护</a> / 诊断',
        title: '诊断',
        lede: '运行时、重连、名单与路由清单。所有状态为合成本地数据；不请求真实服务端。',
        actions: '<button type="button" class="primary" data-action="diagnostics-reconnect"' + (d.reconnect === 'checking' ? ' disabled' : '') + '>模拟重连</button><a class="btn" href="#/maintenance">返回维护</a>'
      }) +
      '<div class="grid-2"><section class="card"><h2>运行时状态</h2>' + factRows([
        ['服务', badge('合成 · 未连接', 'synth')],
        ['OneBot 传输', 'localhost:3001（仅显示文本）'],
        ['数据库', '只读演示；不打开 data/'],
        ['运行连接', runningCount() + ' 个（合成）'],
        ['队列', '0 个真实任务；原型不消费'],
        ['最后检查', '本页加载时（合成）']
      ]) + '<p class="notice info">状态是静态合成，不代表真实进程、端口或鉴权结果。</p></section>' +
      '<section class="card"><h2>重连</h2><p>重连会重新建立传输并重新读取连接状态。未知结果不会被重放，也不会自动重发。</p>' + reconnect + '<div class="actions"><button type="button" data-action="diagnostics-reconnect"' + (d.reconnect === 'checking' ? ' disabled' : '') + '>重新连接（合成）</button></div></section></div>' +
      '<div class="grid-2" style="margin-top:18px">' + listBlock('allow', '允许名单', '允许名单是治理边界之一；原型不读取真实 security 配置。') + listBlock('deny', '拒绝名单', '拒绝优先于允许；原型只演示条目变更。') + '</div>' +
      (d.listError ? '<div class="notice err">' + esc(d.listError) + '</div>' : '') +
      '<section class="card" style="margin-top:18px"><div class="panel-head"><div><h2>16 类路由 · 19 个展开场景</h2><p class="hint">机器人编辑器的 4 个用途标签把 16 类页面展开为 19 个场景。链接只打开本离线原型。</p></div>' + badge('19 行', 'synth') + '</div>' +
        '<div class="table-wrap"><table><thead><tr><th>路由类</th><th>页面</th><th>哈希</th><th>状态</th></tr></thead><tbody>' + routes + '</tbody></table></div>' +
        '<p class="hint">「原型可打开」只表示本页静态路由可达，不代表生产权限、端点或真实数据已验证。</p></section>' +
      '<section class="card" style="margin-top:18px"><h2>身份与来源边界</h2><p>身份合并不自动共享受众；来源失效需要治理检查。直接绑定/解绑账号在当前已核对的 server 端点中没有写接口，因此对象详情只显示“提案，不可执行”。允许/拒绝名单在这里只演示本页状态。</p></section>' +
      '<p class="offline-note">不读取真实 token、Cookie、账号或端口状态；不发起 fetch/XHR/WebSocket。</p>' +
      '</div>';
  }

  function debugHistoryLabel(type) {
    return {
      start: '启动调试覆盖层（需确认）',
      conflict: '更新遇到版本冲突（409），未覆盖',
      refreshed: '刷新服务端版本，等待重新确认',
      applied: '重新确认后应用调试更新',
      stop: '停止调试'
    }[type] || type;
  }

  function renderDebug() {
    var d = state.debug;
    var history = d.history.length ? '<div class="timeline" data-testid="debug-history">' + d.history.slice().reverse().map(function (h) {
      return '<div><strong>' + esc(debugHistoryLabel(h.type)) + '</strong><br><small>' + esc(h.at) + (h.note ? ' · ' + esc(h.note) : '') + '</small></div>';
    }).join('') + '</div>' : '<p class="hint">还没有调试操作。</p>';
    var conflict = '';
    if (d.conflict) {
      conflict = '<section class="card" data-testid="debug-conflict" style="border-color:var(--error)"><div class="panel-head"><div><h2>调试版本冲突</h2><p class="hint">服务端版本已变为 v' + d.serverVersion + '；本次更新没有覆盖。</p></div>' + badge('409 · 未写入', 'err') + '</div><div class="notice err"><strong>expectedVersion 不匹配。</strong><p>请先刷新服务端版本，然后重新确认再应用；也可以直接停止调试。</p></div><div class="actions"><button type="button" class="primary" data-action="debug-refresh">刷新服务端版本（不覆盖）</button><button type="button" class="danger" data-action="debug-stop-ask">停止调试</button></div></section>';
    }
    var startCard;
    if (d.active) {
      startCard = '<section class="card"><h2>调试覆盖层已开启</h2><p>当前版本 <code>v' + d.version + '</code>。覆盖层只在内存；停止后不撤销已经发生的发送或费用，也不回溯历史。</p><div class="debug-update-layout"><div class="card" style="box-shadow:none"><h3>待应用更新（合成）</h3>' + factRows([
        ['表达基调', esc(d.pending.tone)],
        ['模型', esc(d.pending.model)],
        ['说明', '更新只影响本页合成状态；不调用模型']
      ]) + '<div class="actions"><button type="button" class="primary" data-action="debug-update"' + (d.conflict ? ' disabled' : '') + '>模拟更新（第一次冲突）</button><button type="button" data-action="debug-stop-ask">停止调试</button></div></div><div class="card" style="box-shadow:none"><h3>版本保护</h3>' + factRows([
        ['我的 expectedVersion', 'v' + d.version],
        ['服务端版本', 'v' + (d.conflict ? d.serverVersion : d.version)],
        ['冲突状态', d.conflict ? '未覆盖，等待刷新/重新确认' : '无'],
        ['刷新后状态', d.refreshed ? '已刷新，需重新确认' : '未刷新']
      ]) + '</div></div></section>';
    } else {
      startCard = '<section class="card"><h2>启动调试</h2><p>调试是临时内存 overlay，重启即关闭；不影响正常学习，也不代表真实模型表现。首次启动需要显式确认。</p>' +
        '<label class="inline-check"><input type="checkbox" data-debug-confirm' + (d.startConfirm ? ' checked' : '') + '><span>我确认启动临时调试覆盖层 <small>仅本页合成；不重启服务，不改变真实配置。</small></span></label>' +
        '<div class="actions"><button type="button" id="debug-start" class="primary" data-action="debug-start"' + (d.startConfirm ? '' : ' disabled') + '>启动调试</button></div></section>';
    }
    var reapply = d.refreshed && d.active ? '<section class="card"><h2>重新确认</h2><p>已刷新到 v' + d.version + '。重新确认后才会尝试应用更新；不会自动沿用这次被拒绝的版本。</p><label class="inline-check"><input type="checkbox" data-debug-confirm' + (d.startConfirm ? ' checked' : '') + '><span>我已重新核对版本与调试字段</span></label><div class="actions"><button type="button" id="debug-apply" class="primary" data-action="debug-apply"' + (d.startConfirm ? '' : ' disabled') + '>重新确认并应用</button><button type="button" data-action="debug-stop-ask">停止调试</button></div></section>' : '';
    var stopConfirm = d.stopConfirm ? '<div class="confirm"><strong>确认停止调试覆盖层？</strong><p>停止只关闭本页内存 overlay；不撤销已发生的发送或费用，重启也会关闭调试。</p><div class="actions"><button type="button" class="danger" data-action="debug-stop-confirm">确认停止</button><button type="button" data-action="debug-stop-cancel">取消</button></div></div>' : '';
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / <a href="#/maintenance">维护</a> / 调试',
        title: '调试',
        lede: '调试启动、版本冲突、刷新、重新确认与停止。全部是合成交互；不重启、不推送、不调用模型。',
        actions: '<a class="btn" href="#/maintenance">返回维护</a>'
      }) +
      flowBanner('debug') +
      stopConfirm +
      '<div class="grid-2"><div class="stack">' + startCard + reapply + conflict + '</div><div class="stack">' +
        '<section class="card"><h2>调试历史</h2>' + history + '</section>' +
        '<section class="card"><h2>边界</h2><ul class="stack-tight" style="padding-left:20px"><li>调试关闭后不保留状态。</li><li>停止不撤销已发生的发送或费用。</li><li>版本冲突时不覆盖，必须刷新后重新确认。</li><li>原型不调用真实调试端点。</li></ul></section>' +
      '</div></div>' +
      '</div>';
  }

  function renderBackup() {
    var b = state.backup;
    var rows = state.backups.map(function (item) {
      var isPending = !!item.pending;
      var validation = item.validated ? badge('已校验（≠恢复）', 'ok') : (isPending ? badge('创建中', 'warn') : badge('未校验', 'muted'));
      return '<tr data-backup-row="' + esc(item.id) + '"><td><code>' + esc(item.id) + '</code><br><small>' + esc(item.kind) + '</small></td><td>' + esc(item.createdAt) + '</td><td>' + esc(item.size) + '</td><td>' + esc(item.status) + '</td><td>' + validation + '</td><td>' + (isPending ? '<button type="button" class="small" data-action="backup-finish" data-backup="' + esc(item.id) + '">模拟完成创建</button>' : '<button type="button" class="small" data-action="backup-validate" data-backup="' + esc(item.id) + '">校验</button>') + '</td></tr>';
    }).join('');
    var upload = '';
    if (b.uploadSuccess) {
      upload = '<div class="notice ' + (b.uploadError ? 'err' : 'ok') + '" data-testid="backup-upload"><strong>' + (b.uploadError ? '上传备份校验失败' : '上传已受理（202）') + '</strong><p>文件：' + esc(b.uploadFile) + ' · 目标目录：' + esc(b.uploadTarget) + ' · 受理时间：' + esc(b.uploadSuccess.acceptedAt) + '</p>' + (b.uploadError ? '<p>' + esc(b.uploadError) + '</p><p class="hint">文件与上下文保留；没有执行恢复，没有切换正式数据根。</p>' : '<p class="hint">受理不等于校验通过，更不等于已恢复。请继续校验。</p>') + '</div>';
    }
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / <a href="#/maintenance">维护</a> / 备份',
        title: '备份',
        lede: '创建、上传、校验与恢复前置检查。所有文件、目录与校验结果都是合成的；原型不写磁盘、不切换正式数据根。',
        actions: '<a class="btn" href="#/maintenance">返回维护</a>'
      }) +
      (b.notice ? '<div class="notice info">' + esc(b.notice) + '</div>' : '') +
      (b.validateNotice ? '<div class="notice info" data-testid="backup-validate-note">' + esc(b.validateNotice) + '</div>' : '') +
      '<div class="toolbar"><h2>合成备份</h2><button type="button" class="primary" data-action="backup-create">创建手动备份（合成）</button></div>' +
      '<div class="table-wrap"><table><thead><tr><th>备份</th><th>创建时间</th><th>大小</th><th>状态</th><th>校验</th><th>操作</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
      '<p class="notice warn"><strong>创建受理 ≠ 完成；校验 ≠ 恢复。</strong> 202 只表示请求被接受。任何恢复都必须重新验证、重放撤销并关闭收发；本原型不执行恢复。</p>' +
      '<div class="grid-2" style="margin-top:18px"><section class="card" data-testid="backup-upload-panel"><h2>上传备份</h2><p class="hint">只记录本地文件名；不读取、不上传真实文件。</p>' +
        '<div class="field"><label for="backup-file">备份文件</label><input id="backup-file" type="file" accept=".zip,.tar.gz" data-backup-file></div>' +
        '<div class="actions"><button type="button" class="quiet" data-action="backup-upload-demo">使用合成备份文件</button><button type="button" class="primary" data-action="backup-upload">上传并请求校验</button></div>' +
        '<p class="hint">当前文件：' + esc(b.uploadFile || '（尚未选择）') + '</p>' + upload +
        (!b.uploadSuccess && b.uploadError ? '<div class="notice err">' + esc(b.uploadError) + '</div>' : '') +
        (b.uploadSuccess ? '<div class="actions"><button type="button" class="primary" data-action="backup-upload-validate">校验上传备份</button><button type="button" class="quiet" data-action="backup-upload-reset">更换文件</button></div>' : '') +
      '</section>' +
      '<section class="card"><h2>恢复</h2><p>恢复目标必须是新目录；校验通过后才能进入恢复演练。治理未完成时读发双关，完成后仍默认禁发。原型没有恢复按钮的可执行路径。</p><button type="button" disabled title="原型不执行恢复">恢复（本原型不可执行）</button><p class="hint">上传校验失败时保留文件与目标目录上下文，不进入恢复，不切换正式 data/。</p></section></div>' +
      '<p class="offline-note">备份列表为合成数据；不读取 data/、备份目录、manifest 或凭据。</p>' +
      '</div>';
  }

  function renderNotFound() {
    return '<div class="page">' +
      pageHead({
        crumb: '<a href="#/run">运行</a> / 未找到',
        title: '页面不存在',
        lede: '这个哈希不属于原型的 16 类页面。原型不会向服务端请求未知路由。'
      }) +
      emptyBlock('无法识别当前地址。请从四个任务根之一重新进入。') +
      '<div class="actions"><a class="btn primary" href="#/run">运行总览</a><a class="btn" href="#/objects">会话与对象</a><a class="btn" href="#/robot">机器人</a><a class="btn" href="#/maintenance">维护</a></div>' +
      '</div>';
  }

  function render() {
    var route = parseRoute();
    var prev = state.route;
    state.route = route;
    var html;
    if (state.lastRouteKey && state.lastRouteKey.indexOf('activity-detail') === 0 && route.name === 'activity' && state.activity.returnFocus) {
      state.activity.backNotice = true;
      state.scopeFlow.returned = true;
      state.pendingFocus = {
        selector: state.activity.returnFocus.recordId ? '[data-record-link="' + state.activity.returnFocus.recordId + '"], [data-activity-link="' + state.activity.returnFocus.recordId + '"]' : null,
        scrollY: state.activity.returnFocus.scrollY || 0
      };
      state.activity.returnFocus = null;
    }
    if (route.name !== 'activity' && route.name !== 'activity-detail') {
      state.activity.backNotice = false;
      state.activity.returnFocus = null;
    }
    switch (route.name) {
      case 'run': html = renderRun(); break;
      case 'connections': html = renderConnections(); break;
      case 'connection-config': html = renderConnectionConfig(); break;
      case 'connection-detail': html = renderConnectionDetail(route.params[0]); break;
      case 'activity': html = renderActivity(); break;
      case 'activity-detail': html = renderActivityDetail(route.params[0]); break;
      case 'objects': html = renderObjects(); break;
      case 'object-detail': html = renderObjectDetail(route.params[0], route.params[1]); break;
      case 'memory': html = renderMemory(); break;
      case 'robot': html = renderRobot(); break;
      case 'robot-editor': html = renderRobotEditor(route.params[0]); break;
      case 'robot-review': html = renderRobotReview(); break;
      case 'maintenance': html = renderMaintenance(); break;
      case 'diagnostics': html = renderDiagnostics(); break;
      case 'debug': html = renderDebug(); break;
      case 'backup': html = renderBackup(); break;
      default: html = renderNotFound();
    }
    app.dataset.page = route.name;
    app.innerHTML = html;
    document.title = route.title + ' · ' + BASE_TITLE;
    var root = MAIN_ROOT[route.name] || 'run';
    Array.prototype.forEach.call(document.querySelectorAll('[data-root]'), function (link) {
      if (link.getAttribute('data-root') === root) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    });
    var draftTotal = dirtyRobotKeys().length + (state.connectionReview ? 1 : 0) + (filterDirty() ? 1 : 0);
    var draftButton = document.getElementById('drafts');
    if (draftButton) draftButton.textContent = '未提交变更 ' + draftTotal;
    document.documentElement.setAttribute('data-theme', state.theme);
    var routeKey = route.key + '|' + route.params.join('/');
    if (prev && routeKey !== state.lastRouteKey && !state.pendingFlash) state.flash = null;
    renderFlash();
    if (!prev) {
      if (route.name === 'run') state.justInitialised = false;
      window.scrollTo(0, 0);
    } else if (state.pendingFocus) {
      var focusRequest = state.pendingFocus;
      state.pendingFocus = null;
      setTimeout(function () {
        if (focusRequest.selector) {
          var target = app.querySelector(focusRequest.selector);
          if (target) {
            target.focus({ preventScroll: true });
            if (target.closest('tr')) target.closest('tr').classList.add('row-returned');
          }
        }
        window.scrollTo(0, focusRequest.scrollY || 0);
      }, 0);
    } else if (state.pendingFlash && routeKey !== state.lastRouteKey) {
      clearFlash();
    } else if (routeKey !== state.lastRouteKey) {
      window.scrollTo(0, 0);
    }
    state.lastRouteKey = routeKey;
    if (state.pendingFlash) {
      state.flash = state.pendingFlash;
      state.pendingFlash = null;
      renderFlash();
    }
  }

  function routeName() { return state.route ? state.route.name : ''; }
  function showFlash(type, text) { setFlash(type, text); render(); }
  function refreshOn(names) {
    if (names.indexOf(routeName()) !== -1) render();
  }
  function readConnectionDraft() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-form-field]'), function (el) {
      var key = el.getAttribute('data-form-field');
      state.connectionDraft[key] = el.type === 'checkbox' ? el.checked : el.value;
    });
  }
  function readActivityDraft() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-filter-field]'), function (el) {
      state.activity.draft[el.getAttribute('data-filter-field')] = el.value;
    });
  }
  function readObjectDraft() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-object-filter-field]'), function (el) {
      state.objectFilters.draft[el.getAttribute('data-object-filter-field')] = el.value;
    });
  }
  function currentScopeObject() { return scopedObject(); }
  function applyScope(id) {
    var obj = findObject(id);
    if (!obj) return false;
    state.scope = { objectId: obj.id, kind: obj.kind, name: obj.name };
    state.activity.page = 1;
    state.activity.failure = false;
    return true;
  }
  function updateDebugConfirmButton() {
    ['debug-start', 'debug-apply'].forEach(function (id) {
      var button = document.getElementById(id);
      if (button) button.disabled = !state.debug.startConfirm;
    });
  }
  function serverAlternative(key, mine) {
    if (key === 'personaName') return String(mine || '汐') + '（服务端保存）';
    if (key === 'tone') return mine === '克制·简短' ? '温和·直接' : '克制·简短';
    if (key === 'boundaries') return String(mine || '') + ' 服务端并行补充：不确认时不主动外发。';
    if (key === 'welcome') return !mine;
    if (key === 'provider') return mine === 'local' ? 'deepseek' : 'local';
    if (key === 'model') return mine === 'deepseek-chat' ? 'deepseek-flash' : 'deepseek-chat';
    if (key === 'reasoningEffort') return mine === 'medium' ? 'high' : 'medium';
    if (key === 'replyLength') return Math.max(80, Math.min(800, Number(mine || 320) + 80));
    if (key === 'proactive') return !mine;
    if (key === 'quietHours') return '22:30–07:30';
    if (key === 'groupPolicy') return '仅被 @';
    if (key === 'qzoneEnabled') return !mine;
    if (key === 'publishDefault') return '仅草稿';
    if (key === 'commentPolicy') return '可信来源自动回复';
    return String(mine == null ? '' : mine) + '（服务端）';
  }
  function startRobotConflict() {
    var dirty = dirtyRobotKeys();
    var fields = dirty.filter(function (key) { return key !== 'aiApiKey'; });
    var serverValues = clone(state.robot.baseline);
    fields.forEach(function (key) { serverValues[key] = serverAlternative(key, state.robot.draft[key]); });
    var serverUnrelated = [];
    if (dirty.indexOf('signature') === -1) {
      serverValues.signature = '服务端并行保存 · 合成（与本次草稿无关）';
      serverUnrelated.push('signature');
    }
    if (dirty.indexOf('quietHours') === -1) {
      serverValues.quietHours = '22:30–07:30';
      serverUnrelated.push('quietHours');
    }
    state.robot.conflict = {
      serverVersion: state.robot.version + 2,
      fields: fields,
      serverValues: serverValues,
      serverUnrelated: serverUnrelated
    };
    state.robot.conflictChoices = {};
    state.robot.saveError = '';
  }
  function captureActivityReturn(recordId) {
    if (!recordId) return;
    state.activity.returnFocus = {
      recordId: recordId,
      scrollY: window.scrollY,
      page: state.activity.page,
      applied: clone(state.activity.applied)
    };
    state.activity.backNotice = false;
    if (state.scope.objectId) state.scopeFlow.detailOpened = true;
  }

  function onAction(action, el) {
    var id, obj, item, target, kind, entry, value;
    switch (action) {
      case 'pause-ask':
        state.pauseConfirm = true;
        render();
        break;
      case 'pause-confirm':
        state.paused = !state.paused;
        state.pauseConfirm = false;
        render();
        break;
      case 'pause-cancel':
        state.pauseConfirm = false;
        render();
        break;
      case 'review-connection':
        readConnectionDraft();
        state.connectionErrors = [];
        if (!state.connectionDraft.name.trim()) state.connectionErrors.push('请填写连接名称。');
        if (!/^\d{4,6}$/.test(state.connectionDraft.botId)) state.connectionErrors.push('Bot ID 必须是 4–6 位数字（合成）。');
        if (!/^\d{4,6}$/.test(state.connectionDraft.account)) state.connectionErrors.push('OneBot 账号必须是 4–6 位数字（合成）。');
        if (!/^wss?:\/\/\S+$/i.test(state.connectionDraft.wsUrl)) state.connectionErrors.push('WebSocket 地址需要以 ws:// 或 wss:// 开头。');
        if (!state.connectionErrors.length) state.connectionReview = clone(state.connectionDraft);
        render();
        return;
      case 'save-connection':
        readConnectionDraft();
        if (!state.connectionReview || !same(state.connectionReview, state.connectionDraft)) {
          state.connectionErrors = ['请先核对当前填写内容，再保存。'];
          render();
          return;
        }
        var draft = state.connectionDraft;
        state.connNew = {
          id: 'conn-new',
          name: draft.name,
          botId: draft.botId,
          account: draft.account,
          wsUrl: draft.wsUrl,
          enabled: !!draft.enabled,
          status: draft.enabled ? 'stopped' : 'disabled',
          lastSeen: '尚未连接',
          note: draft.note || '新建合成连接',
          switchNote: '',
          readyFlag: false
        };
        state.connFlow = { startRequested: false, checked: false, ready: false, notReadySeen: false };
        go('#/run/connections/conn-new', 'ok', '配置已保存（合成）。连接尚未启动，也没有检查就绪。');
        return;
      case 'enable-connection':
        id = el.getAttribute('data-connection');
        item = findConnection(id);
        if (!item) return;
        item.enabled = true;
        if (item.status === 'disabled') item.status = 'stopped';
        showFlash('ok', '已启用「' + item.name + '」（合成）；仍未启动。');
        return;
      case 'disable-connection':
        id = el.getAttribute('data-connection');
        item = findConnection(id);
        if (!item) return;
        item.enabled = false;
        item.status = 'disabled';
        showFlash('info', '已停用「' + item.name + '」（合成）。');
        return;
      case 'start-connection':
        id = el.getAttribute('data-connection');
        item = findConnection(id);
        if (!item) return;
        if (!item.enabled) { showFlash('err', '连接未启用，不能启动。'); return; }
        if (item.status === 'ready') {
          item.status = 'running';
          item.lastSeen = '刚刚（合成）';
          showFlash('ok', '连接已进入运行中（合成）。没有真实 OneBot 会话。');
          return;
        }
        item.status = 'checking';
        state.connFlow.startRequested = true;
        state.connFlow.checked = true;
        state.connFlow.ready = false;
        render();
        setTimeout(function () {
          if (item.status !== 'checking') return;
          item.status = 'not-ready';
          item.readyFlag = false;
          state.connFlow.notReadySeen = true;
          state.flash = { type: 'warn', text: '启动请求已返回：OneBot 未就绪（合成）。没有显示启动成功。' };
          if (routeName() === 'connection-detail' && state.route.params[0] === item.id) render();
        }, 700);
        return;
      case 'check-readiness':
        id = el.getAttribute('data-connection');
        item = findConnection(id);
        if (!item) return;
        item.status = 'not-ready';
        item.readyFlag = false;
        state.connFlow.checked = true;
        state.connFlow.notReadySeen = true;
        showFlash('warn', '就绪检查仍未通过（合成）：OneBot 账号未登录或端口不可达。');
        return;
      case 'simulate-ready':
        id = el.getAttribute('data-connection');
        item = findConnection(id);
        if (!item) return;
        item.status = 'ready';
        item.readyFlag = true;
        state.connFlow.ready = true;
        showFlash('ok', '合成 OneBot 已就绪；连接仍未启动，需要再次显式启动。');
        return;
      case 'stop-connection-ask':
        id = el.getAttribute('data-connection');
        state.connConfirm = { id: id, type: 'stop' };
        render();
        return;
      case 'stop-connection-confirm':
        id = el.getAttribute('data-connection');
        item = findConnection(id);
        if (item) {
          item.status = item.enabled ? 'stopped' : 'disabled';
          item.lastSeen = '刚刚停止（合成）';
        }
        state.connConfirm = null;
        showFlash('info', '连接已停止（合成）；未回滚历史，也未补发 unknown 消息。');
        return;
      case 'switch-account-ask':
        id = el.getAttribute('data-connection');
        item = findConnection(id);
        if (!item) return;
        state.connConfirm = { id: id, type: 'switch' };
        state.connSwitchAccount = item.account;
        render();
        return;
      case 'switch-account-confirm':
        id = el.getAttribute('data-connection');
        item = findConnection(id);
        if (!item) return;
        var input = document.getElementById('switch-account');
        value = input ? input.value.trim() : state.connSwitchAccount;
        state.connSwitchAccount = value;
        if (!/^\d{4,6}$/.test(value)) {
          showFlash('err', '目标账号必须是 4–6 位数字（合成）。');
          return;
        }
        item.account = value;
        item.switchNote = '目标账号已切换（合成）；未重新验证权限。';
        item.lastSeen = '刚刚切换（合成）';
        state.connConfirm = null;
        showFlash('ok', '目标账号已切换为 ' + value + '（合成）；未补发 unknown 消息。');
        return;
      case 'cancel-connection-confirm':
        state.connConfirm = null;
        state.connSwitchAccount = '';
        render();
        return;
      case 'dismiss-flash':
        state.flash = null;
        renderFlash();
        return;
      case 'open-export':
        state.activity.exportOpen = !state.activity.exportOpen;
        render();
        return;
      case 'apply-activity-filters':
        readActivityDraft();
        state.activity.applied = clone(state.activity.draft);
        state.activity.page = 1;
        state.activity.failure = false;
        state.activity.exportOpen = false;
        render();
        return;
      case 'clear-activity-filters':
        state.activity.draft = EMPTY_FILTERS();
        state.activity.applied = EMPTY_FILTERS();
        state.activity.page = 1;
        state.activity.failure = false;
        state.activity.exportOpen = false;
        render();
        return;
      case 'activity-prev':
        if (state.activity.page > 1) state.activity.page -= 1;
        state.activity.failure = false;
        render();
        return;
      case 'activity-next':
        if (state.activity.failure) {
          onAction('retry-activity-next', el);
          return;
        }
        if (state.activity.page >= activityTotalPages()) return;
        if (state.activity.page === 2 && !state.activity.retryUsed) {
          state.activity.failure = true;
          state.scopeFlow.failureSeen = true;
          state.activity.failureSeen = true;
          render();
          return;
        }
        state.activity.page += 1;
        if (state.activity.page >= 2) state.scopeFlow.page2 = true;
        state.activity.failure = false;
        render();
        return;
      case 'retry-activity-next':
        state.activity.failure = false;
        state.activity.retryUsed = true;
        if (state.activity.page < activityTotalPages()) state.activity.page += 1;
        state.scopeFlow.page2 = true;
        render();
        return;
      case 'dismiss-activity-failure':
        state.activity.failure = false;
        render();
        return;
      case 'back-activity':
        if (!state.activity.returnFocus) {
          state.activity.returnFocus = { recordId: null, scrollY: 0, page: state.activity.page, applied: clone(state.activity.applied) };
        }
        state.activity.backNotice = true;
        go('#/run/activity');
        return;
      case 'apply-object-filters':
        readObjectDraft();
        state.objectFilters.applied = clone(state.objectFilters.draft);
        render();
        return;
      case 'clear-object-filters':
        state.objectFilters.draft = { q: '', kind: 'all' };
        state.objectFilters.applied = { q: '', kind: 'all' };
        render();
        return;
      case 'set-scope':
        if (applyScope(el.getAttribute('data-object'))) {
          showFlash('ok', '任务范围已限定到「' + state.scope.name + '」；身份没有改变。');
        }
        return;
      case 'scope-open-activity':
        if (applyScope(el.getAttribute('data-object'))) go('#/run/activity', 'info', '任务范围已限定到「' + state.scope.name + '」；进入该对象的合成活动。');
        return;
      case 'clear-scope':
        state.scope = { objectId: null, kind: null, name: null };
        state.activity.page = 1;
        state.activity.failure = false;
        showFlash('info', '已清除任务范围；身份与记忆没有被删除。');
        return;
      case 'identity-merge-ask':
        state.identityConfirm = { type: 'merge', objectId: el.getAttribute('data-object') };
        render();
        return;
      case 'identity-split-ask':
        state.identityConfirm = { type: 'split', objectId: el.getAttribute('data-object') };
        render();
        return;
      case 'identity-share-ask':
        state.identityConfirm = { type: 'share', objectId: el.getAttribute('data-object') };
        render();
        return;
      case 'identity-confirm':
        var confirmType = state.identityConfirm ? state.identityConfirm.type : '';
        if (confirmType === 'merge') state.identityMerged = true;
        if (confirmType === 'split') state.identityMerged = false;
        if (confirmType === 'share') state.audienceShared = true;
        state.identityConfirm = null;
        showFlash('ok', confirmType === 'merge' ? '身份已合并（合成）；范围、记忆、受众均未自动合并。' : confirmType === 'split' ? '身份已拆分（合成）；范围与记忆保留。' : '受众已共享（合成）；记忆没有复制。');
        return;
      case 'identity-cancel':
        state.identityConfirm = null;
        render();
        return;
      case 'identity-bind-proposal':
        state.proposalNotice = 'identity-bind';
        render();
        return;
      case 'choose-memory-scope':
        if (applyScope(el.getAttribute('data-object'))) go('#/objects/memory');
        return;
      case 'memory-add':
        obj = currentScopeObject();
        if (!obj) return;
        var contentEl = document.getElementById('memory-content');
        var typeEl = document.getElementById('memory-type');
        var content = contentEl ? contentEl.value.trim() : '';
        if (content.length < 2) {
          state.memoryError = '记忆内容至少需要 2 个字。';
          render();
          return;
        }
        state.memories[obj.id] = state.memories[obj.id] || [];
        state.memories[obj.id].push({ id: 'mem-' + Date.now(), type: typeEl ? typeEl.value : '事实', content: content, updated: todayIso() });
        state.memoryError = '';
        state.scopeFlow.memoryChanged = true;
        showFlash('ok', '已添加 1 条合成记忆，仅作用于「' + obj.name + '」。');
        return;
      case 'memory-delete-ask':
        state.memoryDelete = el.getAttribute('data-memory');
        render();
        return;
      case 'memory-delete-confirm':
        obj = currentScopeObject();
        id = el.getAttribute('data-memory');
        if (obj && id) {
          state.memories[obj.id] = (state.memories[obj.id] || []).filter(function (m) { return m.id !== id; });
          state.scopeFlow.memoryChanged = true;
        }
        state.memoryDelete = null;
        showFlash('ok', '记忆已删除（合成）；仅影响当前对象范围。');
        return;
      case 'memory-delete-cancel':
        state.memoryDelete = null;
        render();
        return;
      case 'memory-clear-ask':
        state.memoryClear = true;
        render();
        return;
      case 'memory-clear-confirm':
        obj = currentScopeObject();
        if (obj) {
          state.memories[obj.id] = [];
          state.scopeFlow.memoryChanged = true;
        }
        state.memoryClear = false;
        showFlash('ok', '当前对象范围的合成记忆已清空；其他对象不受影响。');
        return;
      case 'memory-clear-cancel':
        state.memoryClear = false;
        render();
        return;
      case 'discard-purpose-ask':
        state.robot.discardConfirm = el.getAttribute('data-purpose');
        render();
        return;
      case 'discard-purpose-confirm':
        var purpose = el.getAttribute('data-purpose');
        if (PURPOSE_DEFS[purpose]) {
          PURPOSE_DEFS[purpose].forEach(function (field) { state.robot.draft[field.key] = clone(state.robot.baseline[field.key]); });
          if (purpose === 'model') {
            state.robot.secretMode = 'keep';
            state.robot.secretValue = '';
          }
          state.robot.touched[purpose] = false;
        }
        state.robot.discardConfirm = false;
        state.robot.conflict = null;
        state.robot.conflictChoices = {};
        state.robot.saveError = '';
        showFlash('info', '已放弃「' + (PURPOSE_LABELS[purpose] || '当前') + '」页的未提交修改；其他用途草稿保留。');
        return;
      case 'discard-purpose-cancel':
        state.robot.discardConfirm = false;
        render();
        return;
      case 'discard-all-ask':
        state.robot.discardConfirm = 'all';
        render();
        return;
      case 'discard-all-confirm':
        state.robot.draft = clone(state.robot.baseline);
        state.robot.secretMode = 'keep';
        state.robot.secretValue = '';
        state.robot.discardConfirm = false;
        state.robot.conflict = null;
        state.robot.conflictChoices = {};
        state.robot.saveError = '';
        state.robot.touched = { persona: false, model: false, interaction: false, space: false };
        showFlash('info', '全部未提交变更已放弃（合成）；没有写入服务端。');
        return;
      case 'robot-save':
        if (state.robot.conflict) return;
        if (!state.robot.draft.personaName || !String(state.robot.draft.personaName).trim()) {
          state.robot.saveError = '人格名称不能为空。';
          render();
          return;
        }
        if (Number(state.robot.draft.replyLength) < 80 || Number(state.robot.draft.replyLength) > 800) {
          state.robot.saveError = '回复长度必须在 80–800 字之间。';
          render();
          return;
        }
        if (state.robot.secretMode === 'new' && state.robot.secretValue.length < 8) {
          state.robot.saveError = '选择写入新秘密时，至少需要 8 个字符；秘密不会回显。';
          render();
          return;
        }
        if (!dirtyRobotKeys().length) {
          state.robot.saveError = '没有未提交变更。';
          render();
          return;
        }
        startRobotConflict();
        render();
        return;
      case 'resolve-conflict':
        var conflict = state.robot.conflict;
        if (!conflict || !conflictChoiceComplete()) return;
        var merged = clone(conflict.serverValues);
        var applied = [];
        conflict.fields.forEach(function (key) {
          if (state.robot.conflictChoices[key] === 'mine') {
            merged[key] = clone(state.robot.draft[key]);
            applied.push(FIELD_LABELS[key] || key);
          }
        });
        var secretApplied = false;
        if (state.robot.secretMode === 'new' && state.robot.conflictChoices.aiApiKey === 'new') {
          state.robot.secretVersion += 1;
          secretApplied = true;
          applied.push('AI 密钥');
        }
        var preserved = conflict.serverUnrelated.map(function (key) { return FIELD_LABELS[key] || key; });
        state.robot.version = conflict.serverVersion + 1;
        state.robot.baseline = clone(merged);
        state.robot.draft = clone(merged);
        state.robot.secretMode = 'keep';
        state.robot.secretValue = '';
        state.robot.lastSaved = { at: nowLabel(), version: state.robot.version, applied: applied, preserved: preserved, secretApplied: secretApplied };
        state.robot.conflict = null;
        state.robot.conflictChoices = {};
        state.robot.saveError = '';
        showFlash('ok', '已写入已解决字段（合成）v' + state.robot.version + '；保存不等于生效。');
        return;
      case 'cancel-conflict':
        state.robot.conflict = null;
        state.robot.conflictChoices = {};
        state.robot.saveError = '已取消本次保存；没有写入任何字段。';
        render();
        return;
      case 'sticker-view':
        state.sticker.viewId = el.getAttribute('data-sticker');
        render();
        return;
      case 'sticker-view-close':
        state.sticker.viewId = null;
        render();
        return;
      case 'sticker-edit-ask':
        id = el.getAttribute('data-sticker');
        item = state.stickers.filter(function (s) { return s.id === id; })[0];
        if (!item) return;
        state.sticker.editId = id;
        state.sticker.editTags = item.tags.join(', ');
        render();
        return;
      case 'sticker-edit-save':
        id = el.getAttribute('data-sticker');
        item = state.stickers.filter(function (s) { return s.id === id; })[0];
        target = document.getElementById('sticker-edit-tags');
        var tags = tagsFrom(target ? target.value : state.sticker.editTags);
        if (!item) return;
        if (!tags.length) {
          state.sticker.error = '标签至少需要一个。';
          render();
          return;
        }
        item.tags = tags;
        state.sticker.editId = null;
        state.sticker.error = '';
        state.sticker.notice = '已更新「' + item.summary + '」的合成标签。';
        render();
        return;
      case 'sticker-edit-cancel':
        state.sticker.editId = null;
        render();
        return;
      case 'sticker-delete-ask':
        state.sticker.deleteId = el.getAttribute('data-sticker');
        render();
        return;
      case 'sticker-delete-confirm':
        id = el.getAttribute('data-sticker');
        state.stickers = state.stickers.filter(function (s) { return s.id !== id; });
        state.sticker.deleteId = null;
        state.sticker.notice = '已从合成素材库删除该条目；没有触碰真实表情库。';
        render();
        return;
      case 'sticker-delete-cancel':
        state.sticker.deleteId = null;
        render();
        return;
      case 'sticker-file-demo':
        state.sticker.upload.fileName = '合成素材-新表情.png';
        state.sticker.error = '';
        render();
        return;
      case 'sticker-upload':
        var up = state.sticker.upload;
        if (!up.fileName) { state.sticker.error = '请先选择合成图片文件（或使用合成文件）。'; render(); return; }
        if (!up.summary.trim()) { state.sticker.error = '请填写素材摘要。'; render(); return; }
        var uploadTags = tagsFrom(up.tags);
        if (!uploadTags.length) { state.sticker.error = '至少需要一个标签。'; render(); return; }
        var thumbs = ['a', 'b', 'c', 'd'];
        state.stickers.push({ id: 's-' + Date.now(), name: up.fileName, summary: up.summary.trim(), tags: uploadTags, category: up.category, thumb: thumbs[state.stickers.length % thumbs.length] });
        state.sticker.upload = { fileName: '', summary: '', tags: '', category: '日常' };
        state.sticker.error = '';
        state.sticker.notice = '已加入合成素材库；没有上传二进制，也没有请求真实接口。';
        render();
        return;
      case 'qzone-login':
        state.qzone.loggedIn = true;
        state.qzone.loginStage = 'ok';
        state.qzone.error = '';
        render();
        return;
      case 'qzone-logout':
        state.qzone.loggedIn = false;
        state.qzone.loginStage = 'idle';
        state.qzone.publishStage = 'idle';
        state.qzone.pollStage = 'idle';
        state.qzone.error = '';
        render();
        return;
      case 'qzone-publish':
        if (!state.qzone.loggedIn) { state.qzone.error = '需要先建立合成登录态。'; render(); return; }
        if (state.qzone.text.trim().length < 2) { state.qzone.error = '正文至少需要 2 个字符（合成）。'; render(); return; }
        if (!state.qzone.rights.length) { state.qzone.error = '至少选择一个权限位标签。'; render(); return; }
        state.qzone.published.push({ text: state.qzone.text.trim(), at: nowLabel(), status: '结果未知（合成）', rights: state.qzone.rights.slice(), image: state.qzone.image });
        state.qzone.publishStage = 'submitted';
        state.qzone.publishMessage = '已模拟提交，但没有服务端回执，也没有重试；不能显示为真实发布成功。';
        state.qzone.error = '';
        render();
        return;
      case 'qzone-check-comments':
        state.qzone.commentStatus = '不可用（未连接空间）';
        state.qzone.checkNote = '合成检查：未读取 feed；真实 feed/评论读取能力可能不可用，原型不假装已有评论。';
        render();
        return;
      case 'qzone-poll':
        if (!state.qzone.loggedIn || state.qzone.pollStage === 'checking') return;
        state.qzone.pollStage = 'checking';
        render();
        setTimeout(function () {
          state.qzone.pollStage = 'done';
          state.qzone.lastPoll = nowLabel();
          state.qzone.pollResults = state.qzone.pollResults.concat([
            { title: '审核通过 · 合成', detail: 'post-001 · 仅原型内存', at: nowLabel() },
            { title: '审核中 · 合成', detail: 'post-002 · 无真实回执', at: nowLabel() }
          ]);
          if (routeName() === 'maintenance') render();
        }, 600);
        return;
      case 'extension-enable-ask':
        state.extensions.pendingEnable = el.getAttribute('data-extension');
        render();
        return;
      case 'extension-enable-confirm':
        id = el.getAttribute('data-extension');
        state.extensions.enabled[id] = true;
        state.extensions.pendingEnable = null;
        state.extensions.notice = '扩展已在原型内存中开启（演示）；没有真实写接口，也没有改变运行实例。';
        render();
        return;
      case 'extension-cancel':
        state.extensions.pendingEnable = null;
        render();
        return;
      case 'extension-disable':
        id = el.getAttribute('data-extension');
        state.extensions.enabled[id] = false;
        state.extensions.notice = '扩展已在原型内存中关闭（演示）。';
        render();
        return;
      case 'diagnostics-reconnect':
        if (state.diagnostics.reconnect === 'checking') return;
        state.diagnostics.reconnect = 'checking';
        state.diagnostics.reconnectNote = '';
        render();
        setTimeout(function () {
          state.diagnostics.reconnect = 'ok';
          state.diagnostics.reconnectNote = '已重新建立合成传输；未重放 unknown，也未自动补发消息。最后检查 ' + nowLabel() + '。';
          if (routeName() === 'diagnostics') render();
        }, 600);
        return;
      case 'list-add':
        kind = el.getAttribute('data-list-kind');
        target = document.getElementById(kind === 'allow' ? 'allow-entry' : 'deny-entry');
        value = target ? target.value.trim() : '';
        if (!/^(user|group):\d+$/.test(value)) {
          state.diagnostics.listError = '格式必须是 user:数字 或 group:数字。';
          render();
          return;
        }
        if (state.diagnostics.lists[kind].indexOf(value) !== -1) {
          state.diagnostics.listError = '该条目已在合成名单中。';
          render();
          return;
        }
        state.diagnostics.lists[kind].push(value);
        state.diagnostics.listError = '';
        render();
        return;
      case 'list-delete-ask':
        state.diagnostics.listDelete = el.getAttribute('data-list-kind') + '|' + el.getAttribute('data-list-entry');
        render();
        return;
      case 'list-delete-confirm':
        kind = el.getAttribute('data-list-kind');
        entry = el.getAttribute('data-list-entry');
        state.diagnostics.lists[kind] = state.diagnostics.lists[kind].filter(function (x) { return x !== entry; });
        state.diagnostics.listDelete = null;
        render();
        return;
      case 'list-delete-cancel':
        state.diagnostics.listDelete = null;
        render();
        return;
      case 'debug-start':
        if (state.debug.active || !state.debug.startConfirm) return;
        state.debug.active = true;
        state.debug.startedAt = nowLabel();
        state.debug.error = '';
        state.debug.history.push({ type: 'start', at: nowLabel(), note: '显式确认后启动' });
        showFlash('ok', '调试覆盖层已开启（合成、仅内存）；没有重启服务。');
        return;
      case 'debug-update':
        if (!state.debug.active || state.debug.conflict) return;
        state.debug.conflict = { serverVersion: state.debug.version + 1 };
        state.debug.serverVersion = state.debug.conflict.serverVersion;
        state.debug.history.push({ type: 'conflict', at: nowLabel(), note: '服务端 v' + (state.debug.version + 1) + '，未覆盖' });
        render();
        return;
      case 'debug-refresh':
        if (!state.debug.conflict) return;
        state.debug.version = state.debug.conflict.serverVersion;
        state.debug.serverVersion = state.debug.version;
        state.debug.conflict = null;
        state.debug.refreshed = true;
        state.debug.startConfirm = false;
        state.debug.history.push({ type: 'refreshed', at: nowLabel(), note: '刷新到 v' + state.debug.version });
        render();
        return;
      case 'debug-apply':
        if (!state.debug.active || !state.debug.refreshed || !state.debug.startConfirm) return;
        state.debug.version += 1;
        state.debug.lastApplied = nowLabel();
        state.debug.conflict = null;
        state.debug.refreshed = false;
        state.debug.startConfirm = false;
        state.debug.history.push({ type: 'applied', at: nowLabel(), note: '重新确认后应用到 v' + state.debug.version });
        showFlash('ok', '调试更新已应用（合成）v' + state.debug.version + '；没有调用模型。');
        return;
      case 'debug-stop-ask':
        state.debug.stopConfirm = true;
        render();
        return;
      case 'debug-stop-confirm':
        state.debug.active = false;
        state.debug.stopConfirm = false;
        state.debug.refreshed = false;
        state.debug.conflict = null;
        state.debug.startConfirm = false;
        state.debug.history.push({ type: 'stop', at: nowLabel(), note: '关闭内存 overlay' });
        showFlash('info', '调试覆盖层已停止（合成）；不撤销已发生的发送或费用。');
        return;
      case 'debug-stop-cancel':
        state.debug.stopConfirm = false;
        render();
        return;
      case 'backup-create':
        var stamp = dateStamp();
        var backupId = 'bk-' + stamp.replace(/[^0-9]/g, '').slice(0, 12) + '-' + (state.backups.length + 1);
        state.backups.push({ id: backupId, createdAt: stamp, kind: '手动 · 合成', size: '—', status: '已受理（202）', validated: false, pending: true, precheck: false });
        state.backup.createPending = backupId;
        state.backup.notice = '创建请求已受理（合成 202）。受理不等于完成，也不等于可恢复。';
        render();
        return;
      case 'backup-finish':
        id = el.getAttribute('data-backup');
        item = state.backups.filter(function (b) { return b.id === id; })[0];
        if (!item) return;
        item.pending = false;
        item.status = '已创建';
        item.size = '18.6 MB';
        state.backup.createPending = null;
        state.backup.notice = '合成备份已完成创建；仍需校验，校验也不等于恢复。';
        render();
        return;
      case 'backup-validate':
        id = el.getAttribute('data-backup');
        item = state.backups.filter(function (b) { return b.id === id; })[0];
        if (!item) return;
        if (item.pending) {
          state.backup.validateNotice = '该备份仍在创建中，不能校验。';
          render();
          return;
        }
        item.validated = true;
        item.status = '已校验（≠恢复）';
        state.backup.validateNotice = '校验通过（合成）只表示 manifest 与结构符合；没有恢复，也没有切换正式 data/。';
        render();
        return;
      case 'backup-upload-demo':
        state.backup.uploadFile = '空间备份-合成.zip';
        state.backup.uploadSuccess = null;
        state.backup.uploadError = null;
        state.backup.uploadNote = '已选择合成备份文件；没有读取真实文件。';
        render();
        return;
      case 'backup-upload':
        if (!state.backup.uploadFile) {
          state.backup.uploadError = '请先选择合成备份文件（或使用合成文件）。';
          state.backup.uploadSuccess = null;
          state.backup.uploadNote = '上传未开始。';
          render();
          return;
        }
        state.backup.uploadSuccess = { acceptedAt: nowLabel(), name: state.backup.uploadFile, validated: false };
        state.backup.uploadError = null;
        state.backup.notice = '上传请求已受理（合成 202）；受理不等于校验通过。';
        render();
        return;
      case 'backup-upload-validate':
        if (!state.backup.uploadSuccess) return;
        state.backup.uploadSuccess.validated = false;
        state.backup.uploadError = 'manifest 校验失败（合成）：checksum 与条目不一致。文件与目标目录上下文保留；没有恢复，没有切换正式数据根。';
        render();
        return;
      case 'backup-upload-reset':
        state.backup.uploadFile = null;
        state.backup.uploadSuccess = null;
        state.backup.uploadError = null;
        state.backup.uploadNote = '';
        render();
        return;
      case 'open-record':
      case 'open-object':
        return;
      default:
        return;
    }
  }

  document.addEventListener('click', function (event) {
    var target = event.target.closest('[data-action]');
    var link = event.target.closest('a[href]');
    if (link) {
      var href = link.getAttribute('href') || '';
      if (href.indexOf('#/run/activity/') === 0) captureActivityReturn(href.split('/').pop());
      if (link.closest('#drawer')) drawer.close();
    }
    if (!target) return;
    var action = target.getAttribute('data-action');
    if (action === 'open-record' || action === 'open-object') return;
    event.preventDefault();
    onAction(action, target);
  });

  document.addEventListener('input', function (event) {
    var el = event.target;
    if (el.id === 'switch-account') { state.connSwitchAccount = el.value; return; }
    var formField = el.getAttribute('data-form-field');
    if (formField) {
      state.connectionDraft[formField] = el.type === 'checkbox' ? el.checked : el.value;
      state.connectionReview = null;
      state.connectionErrors = [];
      return;
    }
    var filterField = el.getAttribute('data-filter-field');
    if (filterField) { state.activity.draft[filterField] = el.value; return; }
    var objectField = el.getAttribute('data-object-filter-field');
    if (objectField) { state.objectFilters.draft[objectField] = el.value; return; }
    var draftKey = el.getAttribute('data-draft-key');
    if (draftKey) {
      if (el.type === 'checkbox') state.robot.draft[draftKey] = el.checked;
      else if (el.type === 'number') state.robot.draft[draftKey] = Number(el.value);
      else state.robot.draft[draftKey] = el.value;
      state.robot.saveError = '';
      var touchedPurpose = purposeOfKey(draftKey);
      if (touchedPurpose) state.robot.touched[touchedPurpose] = true;
      return;
    }
    if (el.hasAttribute('data-secret-value')) { state.robot.secretValue = el.value; return; }
    if (el.hasAttribute('data-sticker-query')) { state.sticker.query = el.value; return; }
    if (el.hasAttribute('data-sticker-edit-tags')) { state.sticker.editTags = el.value; return; }
    var uploadField = el.getAttribute('data-sticker-upload');
    if (uploadField) { state.sticker.upload[uploadField] = el.value; return; }
    if (el.hasAttribute('data-qzone-text')) { state.qzone.text = el.value; return; }
  });

  document.addEventListener('change', function (event) {
    var el = event.target;
    var formField = el.getAttribute('data-form-field');
    if (formField) {
      var hadReview = !!state.connectionReview;
      state.connectionDraft[formField] = el.type === 'checkbox' ? el.checked : el.value;
      state.connectionReview = null;
      state.connectionErrors = [];
      if (el.type === 'checkbox' || hadReview) render();
      return;
    }
    var filterField = el.getAttribute('data-filter-field');
    if (filterField) {
      state.activity.draft[filterField] = el.value;
      render();
      return;
    }
    var objectField = el.getAttribute('data-object-filter-field');
    if (objectField) {
      state.objectFilters.draft[objectField] = el.value;
      render();
      return;
    }
    var draftKey = el.getAttribute('data-draft-key');
    if (draftKey) {
      if (el.type === 'checkbox') state.robot.draft[draftKey] = el.checked;
      else if (el.type === 'number') state.robot.draft[draftKey] = Number(el.value);
      else state.robot.draft[draftKey] = el.value;
      state.robot.saveError = '';
      var changedPurpose = purposeOfKey(draftKey);
      if (changedPurpose) state.robot.touched[changedPurpose] = true;
      if (el.tagName === 'SELECT' || el.type === 'checkbox' || el.type === 'radio') render();
      return;
    }
    var secretMode = el.getAttribute('data-secret-mode');
    if (secretMode) {
      state.robot.secretMode = secretMode;
      if (secretMode === 'keep') state.robot.secretValue = '';
      render();
      return;
    }
    var conflictKey = el.getAttribute('data-conflict-key');
    if (conflictKey) {
      state.robot.conflictChoices[conflictKey] = el.value;
      render();
      return;
    }
    if (el.hasAttribute('data-debug-confirm')) {
      state.debug.startConfirm = el.checked;
      updateDebugConfirmButton();
      return;
    }
    if (el.hasAttribute('data-sticker-file')) {
      var file = el.files && el.files[0];
      if (file) state.sticker.upload.fileName = file.name;
      state.sticker.error = '';
      render();
      return;
    }
    if (el.hasAttribute('data-backup-file')) {
      var backupFile = el.files && el.files[0];
      if (backupFile) state.backup.uploadFile = backupFile.name;
      state.backup.uploadSuccess = null;
      state.backup.uploadError = null;
      render();
      return;
    }
    if (el.hasAttribute('data-sticker-query')) {
      state.sticker.query = el.value;
      render();
      return;
    }
    if (el.hasAttribute('data-qzone-right')) {
      var rights = [];
      Array.prototype.forEach.call(document.querySelectorAll('[data-qzone-right]:checked'), function (box) { rights.push(box.value); });
      state.qzone.rights = rights;
      return;
    }
    if (el.hasAttribute('data-qzone-image')) {
      state.qzone.image = el.checked;
      return;
    }
  });

  document.addEventListener('submit', function (event) {
    event.preventDefault();
  });

  window.addEventListener('hashchange', render);

  var themeButton = document.getElementById('theme');
  if (themeButton) themeButton.addEventListener('click', function () {
    state.theme = state.theme === 'light' ? 'dark' : 'light';
    render();
  });
  var draftButton = document.getElementById('drafts');
  if (draftButton) draftButton.addEventListener('click', function () {
    if (location.hash === '#/robot/review') render();
    else location.hash = '#/robot/review';
  });
  var menuButton = document.getElementById('menu');
  if (menuButton) menuButton.addEventListener('click', function () {
    if (!drawer.open) drawer.showModal();
  });
  var closeMenu = document.getElementById('close-menu');
  if (closeMenu) closeMenu.addEventListener('click', function () { drawer.close(); });

  if (!location.hash || location.hash === '#') location.hash = '#/run';
  render();
})();
