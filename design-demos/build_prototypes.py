from pathlib import Path

ROOT = Path(__file__).parent
LOGO = '''<svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true"><g stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"><path d="M7.5 4.5h9M7.5 19.5h9M9.5 4.5v15M14.5 4.5v15M9.5 8l5 2.2M9.5 11.2l5 2.2M9.5 14.4l5 2.2M14.5 17.8c1.8 0 2.8 1 2.8 2.2"/></g></svg>'''
CSS = r'''
:root {
  --paper: #faf9f6; --side: #f0eeea; --raised: #fffefc;
  --ink: #282723; --muted: #69655e; --line: #d9d5cc;
  --quiet: #eeece6; --active: #e4e0d7; --error: #964836;
  --serif: "Source Han Serif SC", "思源宋体", "Noto Serif CJK SC", "Songti SC", SimSun, serif;
  color-scheme: light;
}
[data-theme="dark"] {
  --paper: #242421; --side: #1c1d1a; --raised: #2b2c28;
  --ink: #f0eee7; --muted: #b8b4a9; --line: #484943;
  --quiet: #32332e; --active: #3f413a; --error: #edb4a3;
  color-scheme: dark;
}
* { box-sizing: border-box; }
body { margin: 0; font: 16px/1.65 var(--serif); background: var(--paper); color: var(--ink); }
button, input, select { font: inherit; color: inherit; }
button { cursor: pointer; min-height: 44px; padding: 8px 16px; border: 1px solid var(--line); background: transparent; border-radius: 7px; }
button:hover:not(:disabled) { background: var(--quiet); }
button:disabled { opacity: .45; cursor: default; }
button:focus-visible, a:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--ink); outline-offset: 4px; }
a { color: inherit; text-underline-offset: 4px; }
button.primary { color: var(--paper); background: var(--ink); border-color: var(--ink); }
button.primary:hover { opacity: .88; background: var(--ink); }
input, select { min-height: 44px; background: var(--raised); border: 1px solid var(--line); border-radius: 6px; padding: 8px 12px; width: 100%; }
input[type=checkbox] { width: 16px; min-height: 16px; accent-color: var(--ink); }
label { display: block; }
.mono, code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: .85em; overflow-wrap: anywhere; }
.muted, .sub { color: var(--muted); }
small, .small { font-size: 13px; }
h1, h2, h3, p { margin: 0; }
h1 { font-size: 40px; line-height: 1.25; font-weight: 500; letter-spacing: -.03em; }
h2 { font-size: 24px; font-weight: 500; line-height: 1.5; }
h3 { font-size: 18px; font-weight: 600; }
.demo-notice { min-height: 36px; padding: 7px 22px; background: var(--ink); color: var(--paper); font: 12px/1.7 var(--serif); display: flex; justify-content: space-between; gap: 12px; }
.demo-notice span:last-child { opacity: .85; }
.brand { display: flex; align-items: center; gap: 10px; font-size: 22px; font-weight: 600; white-space: nowrap; }
.brand small { font-size: 12px; font-weight: 400; }
.shell { min-height: calc(100vh - 36px); }
.rail { width: 226px; position: fixed; top: 36px; bottom: 0; padding: 28px 20px; background: var(--side); border-right: 1px solid var(--line); display: flex; flex-direction: column; }
.rail .brand { margin: 0 8px 32px; }
.nav-group { margin: 0 0 20px; }
.nav-group > p { color: var(--muted); margin: 0 12px 5px; font-size: 12px; }
nav button { text-align: left; border: 0; display: block; width: 100%; margin: 2px 0; padding: 8px 12px; border-radius: 6px; }
nav button[aria-current=page] { background: var(--active); font-weight: 600; }
.rail-foot { margin-top: auto; border-top: 1px solid var(--line); padding-top: 14px; }
.rail-foot p { font-size: 13px; margin-bottom: 10px; color: var(--muted); }
.workspace { margin-left: 226px; padding: 24px 44px 36px; }
.topline { display: flex; align-items: center; justify-content: space-between; margin-bottom: 20px; gap: 12px; }
.breadcrumb { color: var(--muted); font-size: 14px; }
.breadcrumb span { padding: 0 8px; }
.quiet-button { border: 0; padding: 4px 10px; }
.mobile-menu { display: none; }
.pagehead { display: flex; align-items: flex-end; justify-content: space-between; gap: 20px; padding-bottom: 26px; }
.pagehead p { margin-top: 10px; max-width: 650px; color: var(--muted); font-size: 15px; }
.count { font-size: 13px; color: var(--muted); white-space: nowrap; }
.searchline { border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); padding: 20px 0; }
.query-grid { display: grid; grid-template-columns: minmax(210px, 1fr) 180px 140px auto; align-items: end; gap: 12px; }
.query-grid label { font-size: 13px; }
.query-grid input, .query-grid select { display: block; margin-top: 5px; font-size: 15px; }
.applied { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 12px; font-size: 13px; color: var(--muted); padding: 14px 0; }
.pill { padding: 3px 8px; border: 1px solid var(--line); border-radius: 4px; font-size: 12px; white-space: nowrap; }
.table-wrap { width: 100%; overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th { font-size: 12px; color: var(--muted); font-weight: 400; text-align: left; padding: 12px 14px; border-bottom: 1px solid var(--line); }
td { padding: 14px 14px; border-bottom: 1px solid var(--line); vertical-align: top; }
td:first-child, th:first-child { padding-left: 0; }
td:last-child { padding-right: 0; }
.row-title { padding: 0; text-align: left; border: 0; display: block; min-height: 32px; font-size: 17px; }
.row-title:hover { text-decoration: underline; text-underline-offset: 4px; background: transparent !important; }
.row-title + p { font-size: 13px; color: var(--muted); margin-top: 5px; }
.kind { min-width: 90px; }
.date-cell { font-family: ui-monospace, monospace; font-size: 13px; color: var(--muted); padding-top: 26px; white-space: nowrap; }
.pagefooter { display: flex; justify-content: space-between; align-items: center; gap: 12px; border-bottom: 1px solid var(--line); padding: 20px 0; }
.pagefooter .buttons { display: flex; gap: 8px; }
.footer-note { padding-top: 16px; display: flex; justify-content: space-between; gap: 18px; color: var(--muted); font-size: 12px; }
.fixture-control { padding: 12px 0; margin-top: 8px; border-top: 1px dashed var(--line); color: var(--muted); font-size: 12px; }
.fixture-control summary { cursor: pointer; }
.fixture-control label { display: flex; align-items: center; gap: 8px; padding: 8px 0; font-size: 13px; }
.feedback { padding: 14px 18px; background: var(--quiet); border: 1px solid var(--line); margin: 10px 0; font-size: 14px; }
.feedback.error { color: var(--error); border-color: var(--error); }
.record-layout { display: block; }
.inspector { display: none; }
.detail-article { max-width: 800px; margin: 12px auto; }
.back { margin-bottom: 26px; }
.detail-meta { display: flex; gap: 12px; align-items: center; margin: 18px 0 30px; }
.record-body { font-size: 21px; line-height: 1.9; padding: 30px 0 36px; border-top: 1px solid var(--line); border-bottom: 1px solid var(--line); }
.detail-article h2 { margin-top: 26px; margin-bottom: 14px; }
dl { margin: 0; }
.info-row { display: grid; grid-template-columns: 130px 1fr; gap: 20px; padding: 12px 0; border-bottom: 1px solid var(--line); }
dt { color: var(--muted); font-size: 14px; }
dd { margin: 0; overflow-wrap: anywhere; }
.settings-layout { display: grid; grid-template-columns: 190px minmax(0, 1fr); gap: 44px; }
.settings-menu { border-top: 1px solid var(--line); padding-top: 14px; }
.settings-menu button { display: block; width: 100%; text-align: left; border: 0; }
.settings-menu .on { background: var(--quiet); }
.settings-content { max-width: 730px; }
.sectionhead { display: flex; align-items: center; justify-content: space-between; gap: 18px; padding: 0 0 18px; border-bottom: 1px solid var(--line); }
.sectionhead p { color: var(--muted); font-size: 14px; margin-top: 5px; }
.readrow { display: grid; grid-template-columns: 180px 1fr; padding: 24px 0; border-bottom: 1px solid var(--line); }
.readrow p { color: var(--muted); font-size: 13px; margin-top: 5px; }
.form-field { border-bottom: 1px solid var(--line); padding: 22px 0; }
.form-field label { margin-bottom: 8px; }
.form-field p { color: var(--muted); font-size: 13px; margin-top: 8px; }
.form-field input, .form-field select { max-width: 360px; }
.draftbar { display: flex; justify-content: space-between; align-items: center; gap: 14px; background: var(--quiet); border: 1px solid var(--line); padding: 14px 18px; margin-bottom: 24px; font-size: 14px; }
.actions { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 26px; }
.review-table td, .review-table th { padding: 16px 10px; }
.conflict { margin: 20px 0; border: 1px solid var(--line); padding: 18px; }
.conflict label { padding: 6px 0; }
.overview-summary { border-top: 1px solid var(--line); padding: 28px 0; max-width: 850px; }
.overview-summary .lead { font-size: 28px; line-height: 1.6; margin-bottom: 30px; }
.overview-list { display: grid; grid-template-columns: 1fr 1fr; gap: 0 36px; }
.overview-list button { border: 0; border-bottom: 1px solid var(--line); border-radius: 0; text-align: left; padding: 20px 0; }
.overview-list span { display: block; font-size: 13px; color: var(--muted); }
.instance { border-top: 1px solid var(--line); padding: 24px 0; }
.instance h3 { margin-bottom: 8px; }
.instance-state { display: flex; gap: 20px; flex-wrap: wrap; margin: 18px 0; }
.timeline { display: none; }
.toast { min-height: 24px; font-size: 14px; }
body[data-direction="b"] .rail { display: none; }
body[data-direction="b"] .workspace { margin-left: 0; padding: 24px 48px 40px; }
body[data-direction="b"] .global-top { display: flex; align-items: center; justify-content: space-between; padding: 10px 48px; border-bottom: 1px solid var(--line); background: var(--raised); gap: 20px; }
body[data-direction="b"] .global-top nav { display: flex; gap: 14px; }
body[data-direction="b"] .global-top nav button { padding: 8px 18px; white-space: nowrap; }
body[data-direction="b"] .topline { margin-bottom: 22px; }
body[data-direction="b"] h1 { font-size: 34px; }
body[data-direction="b"] .query-grid { grid-template-columns: minmax(170px, 1fr) 150px 130px auto; }
body[data-direction="b"] .record-layout { display: grid; grid-template-columns: minmax(0, 1.14fr) minmax(340px, 1fr); border-top: 1px solid var(--line); }
body[data-direction="b"] .searchline { border-top: 0; }
body[data-direction="b"] .record-list { padding-right: 30px; }
body[data-direction="b"] .inspector { display: block; padding: 24px 0 0 32px; border-left: 1px solid var(--line); }
body[data-direction="b"] .inspector .record-body { font-size: 18px; margin-top: 14px; padding: 20px 0 24px; }
body[data-direction="b"] .inspector h2 { font-size: 25px; margin: 12px 0; }
body[data-direction="b"] .kind { display: none; }
body[data-direction="b"] .date-cell { width: 76px; }
body[data-direction="b"] tr.selected { background: var(--quiet); }
body[data-direction="b"] td { padding-top: 12px; padding-bottom: 12px; }
body[data-direction="b"] .row-title { font-size: 16px; }
body[data-direction="b"] .settings-layout { gap: 60px; grid-template-columns: 240px 1fr; }
body[data-direction="c"] .rail { width: 280px; padding: 24px 32px; overflow-y: auto; }
body[data-direction="c"] .rail .brand { margin-bottom: 20px; }
body[data-direction="c"] .rail-foot { padding-top: 10px; }
body[data-direction="c"] .workspace { margin-left: 280px; padding: 30px 54px 40px; }
body[data-direction="c"] .rail nav { margin-top: 18px; }
body[data-direction="c"] .rail .brand { margin-left: 0; }
body[data-direction="c"] .rail-intro { display: block; border-bottom: 1px solid var(--line); padding-bottom: 25px; }
body[data-direction="c"] .rail-intro h2 { font-size: 36px; }
body[data-direction="c"] .rail-intro p { color: var(--muted); margin-top: 12px; font-size: 14px; }
body[data-direction="c"] .nav-group { margin-bottom: 10px; }
body[data-direction="c"] .nav-group > p { margin-left: 0; }
body[data-direction="c"] nav button { padding-left: 0; }
body[data-direction="c"] nav button[aria-current=page] { background: transparent; text-decoration: underline; text-underline-offset: 8px; }
body[data-direction="c"] .table-wrap { display: none; }
body[data-direction="c"] .timeline { display: block; }
body[data-direction="c"] .timeline-row { display: grid; grid-template-columns: 100px 1fr auto; align-items: start; gap: 20px; padding: 16px 0; border-bottom: 1px solid var(--line); }
body[data-direction="c"] .timeline-row time { color: var(--muted); font-family: monospace; padding-top: 5px; }
body[data-direction="c"] .row-title { font-size: 20px; }
body[data-direction="c"] .timeline-row p { color: var(--muted); font-size: 14px; margin-top: 7px; }
body[data-direction="c"] .settings-layout { grid-template-columns: 1fr; gap: 24px; max-width: 840px; }
body[data-direction="c"] .settings-menu { display: flex; gap: 8px; border-top: 0; }
body[data-direction="c"] .settings-menu button { width: auto; border: 1px solid var(--line); }
.global-top, .rail-intro { display: none; }
.mobile-drawer { display: none; }
.mobile-drawer[open] { display: block; background: var(--paper); color: var(--ink); border: 1px solid var(--line); width: min(420px, calc(100% - 32px)); max-height: calc(100% - 40px); padding: 24px; }
.mobile-drawer::backdrop { background: rgb(0 0 0 / .4); }
.drawer-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; }
@media (min-width: 1550px) { .workspace { max-width: 1550px; } }
@media (max-width: 1050px) {
 .workspace, body[data-direction="c"] .workspace { padding-left: 28px; padding-right: 28px; }
 .query-grid, body[data-direction="b"] .query-grid { grid-template-columns: 1fr 1fr; }
 .query-grid .primary { align-self: end; }
 body[data-direction="b"] .record-layout { grid-template-columns: 1fr 1fr; }
 body[data-direction="b"] .global-top { padding-left: 28px; padding-right: 28px; }
 .settings-layout { grid-template-columns: 150px 1fr; gap: 20px; }
 body[data-direction="c"] .rail { width: 226px; padding: 28px 20px; }
 body[data-direction="c"] .workspace { margin-left: 226px; }
}
@media (max-width: 760px) {
 body { font-size: 16px; }
 .rail, body[data-direction="c"] .rail, body[data-direction="b"] .global-top { display: none; }
 .workspace, body[data-direction="b"] .workspace, body[data-direction="c"] .workspace { margin-left: 0; padding: 18px 20px 30px; }
 .demo-notice { padding: 8px 20px; font-size: 12px; }
 .demo-notice span:last-child { display: none; }
 .mobile-menu { display: block; }
 .topline { margin-bottom: 28px; }
 h1, body[data-direction="b"] h1 { font-size: 32px; }
 .pagehead { display: block; padding-bottom: 24px; }
 .pagehead .count { display: block; margin-top: 12px; }
 .pagehead p { font-size: 16px; }
 .query-grid, body[data-direction="b"] .query-grid { grid-template-columns: 1fr 1fr; }
 .query-grid label:first-child { grid-column: 1 / -1; }
 .query-grid label, .query-grid input, .query-grid select { font-size: 16px; }
 .query-grid .primary { grid-column: 1 / -1; }
 .table-wrap { overflow: visible; }
 table, tbody, tr, td { display: block; }
 thead { display: none; }
 tr { padding: 16px 0; border-bottom: 1px solid var(--line); }
 td { padding: 0; border: 0; }
 .date-cell { display: inline-block; padding: 8px 12px 0 0; }
 .kind { display: none; }
 td:last-child { padding-top: 8px; }
 .row-title, body[data-direction="b"] .row-title { font-size: 19px; }
 .row-title + p, .footer-note, .small { font-size: 14px; }
 .pagefooter { align-items: flex-start; flex-direction: column; }
 .pagefooter .buttons { width: 100%; }
 .pagefooter .buttons button { flex: 1; }
 .footer-note { flex-direction: column; }
 .settings-layout, body[data-direction="b"] .settings-layout { grid-template-columns: 1fr; gap: 25px; }
 .settings-menu { display: flex; flex-wrap: wrap; }
 .settings-menu button { width: auto; }
 .sectionhead { align-items: flex-start; }
 .readrow { grid-template-columns: 1fr; gap: 8px; }
 .readrow p, .form-field p { font-size: 14px; }
 .draftbar { align-items: flex-start; flex-direction: column; }
 .review-table td { padding: 7px 0; }
 .review-table td:before { color: var(--muted); }
 .review-table td:nth-child(2):before { content: '原值：'; }
 .review-table td:nth-child(3):before { content: '草稿：'; }
 .review-table tr { padding: 16px; }
 .info-row { grid-template-columns: 100px 1fr; gap: 10px; }
 .detail-article { margin-top: 0; }
 .record-body { font-size: 21px; }
 .overview-list { grid-template-columns: 1fr; }
 body[data-direction="b"] .record-layout { display: block; }
 body[data-direction="b"] .record-list { padding-right: 0; }
 body[data-direction="b"] .inspector { display: none; }
 body[data-direction="c"] .timeline-row { grid-template-columns: 1fr auto; gap: 7px; }
 body[data-direction="c"] .timeline-row time { grid-column: 1/-1; font-size: 14px; }
 body[data-direction="c"] .timeline-row p { font-size: 16px; }
 .mobile-drawer[open] { display: block; background: var(--paper); color: var(--ink); border: 1px solid var(--line); width: calc(100% - 32px); max-height: calc(100% - 40px); padding: 24px; }
 .mobile-drawer::backdrop { background: rgb(0 0 0 / .4); }
 .drawer-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px; }
}
'''

SCRIPT = r'''
const kind = document.body.dataset.direction;
const all = [
 {id:'demo-01',time:'14:32',channel:'合成私聊',title:'今晚再聊一会儿吧',text:'这条消息只用于展示记录详情。它不是实际用户的消息，内容和时间均为合成。',status:'已送达',type:'对话',origin:'测试用户甲'},
 {id:'demo-02',time:'14:28',channel:'合成群聊',title:'关于新的群聊话题',text:'此处演示一条已采集、未进入互动的群聊记录。采集不代表一定回复。',status:'仅采集',type:'采集',origin:'测试用户乙'},
 {id:'demo-03',time:'14:16',channel:'合成私聊',title:'这一次发送结果仍未确认',text:'传输请求已经开始，但没有足够证据确认送达。设计中保留未知状态，不提供盲目重新发送。',status:'结果未知',type:'投递',origin:'测试用户甲'},
 {id:'demo-04',time:'13:54',channel:'合成群聊',title:'下午好，今天有什么新鲜事',text:'这是一段用于展示列表摘要与来源关系的合成内容，不含真实聊天数据。',status:'已送达',type:'对话',origin:'测试用户丙'},
 {id:'demo-05',time:'13:42',channel:'合成私聊',title:'周末想去海边走走',text:'这是第二页的合成记录。返回后应保持当前页位，而不是重置到第一页。',status:'已送达',type:'对话',origin:'测试用户丁'},
 {id:'demo-06',time:'13:31',channel:'合成群聊',title:'收藏的那段游戏音乐',text:'这是一条用于连续浏览的合成记录。',status:'仅采集',type:'采集',origin:'测试用户乙'},
 {id:'demo-07',time:'13:26',channel:'合成私聊',title:'一条保留不确定性的记录',text:'没有确认送达，因此不能把它计为成功；也不能自动改用别的实例补发。',status:'结果未知',type:'投递',origin:'测试用户丁'},
 {id:'demo-08',time:'13:02',channel:'合成群聊',title:'刚刚提到的那本书',text:'第三方来源不会因为出现在摘要里就变为已授权的事实。此处仅展示阅读层级。',status:'已送达',type:'对话',origin:'测试用户丙'},
 {id:'demo-09',time:'12:46',channel:'合成私聊',title:'今日较早的一条记录',text:'合成示例，分页末尾没有下一批，不虚构总页数。',status:'已送达',type:'对话',origin:'测试用户甲'},
 {id:'demo-10',time:'12:18',channel:'合成群聊',title:'午间的话题',text:'合成示例，用于展示末页边界。',status:'仅采集',type:'采集',origin:'测试用户乙'}
];
const state = {page:0, filter:'全部状态',query:'',queryDraft:'',filterDraft:'全部状态',selected:all[0].id,
  failNext:false,busy:false,feedback:'',scroll:0,focus:'',section:'conversation',mode:'read',
  baseline:{style:'自然',budget:'12',proactive:'关闭'}, draft:null,conflict:false,choice:'',reviewed:false,bridgeFeedback:'',draftNotice:''};
const labels={style:'表达方式',budget:'每日预算上限（元）',proactive:'主动场景'};
const $ = q=>document.querySelector(q);
const esc = value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const records=()=>all.filter(x=>(state.filter==='全部状态'||x.status===state.filter)&&(!state.query||x.title.includes(state.query)||x.origin.includes(state.query)));
const visible=()=>records().slice(state.page*4,state.page*4+4);
const badge=x=>`<span class="pill">${esc(x)}</span>`;
const route=()=>location.hash.slice(1)||'records';
const breadcrumb=()=>route().startsWith('settings')?'设置':route().startsWith('record/')?'记录 / 阅读':'记录';
function options(values,selected) {return values.map(v=>`<option ${v===selected?'selected':''}>${esc(v)}</option>`).join('');}
function navGroups(){return `<div class="nav-group"><p>运行与配置</p><button data-route="overview">概览</button><button data-route="settings">设置</button><button data-route="diagnostics">诊断与备份</button></div><div class="nav-group"><p>活动与对象</p><button data-route="records">记录</button><button data-route="identities">身份与关系</button><button data-route="groups">群与空间</button><button data-route="memories">记忆与资料</button></div><div class="nav-group"><p>人格与能力</p><button data-route="persona">人格</button><button data-route="extensions">扩展</button></div>`;}
function recordTable(){return `<div class="table-wrap"><table><thead><tr><th>时间</th><th>内容与来源</th><th class="kind">类型</th><th>投递状态</th></tr></thead><tbody>${visible().map(r=>`<tr class="${state.selected===r.id?'selected':''}"><td class="date-cell">${r.time}</td><td><button class="row-title" id="row-${r.id}" data-record="${r.id}">${esc(r.title)}</button><p>${r.origin} / ${r.channel}</p></td><td class="kind"><span class="small muted">${r.type}</span></td><td>${badge(r.status)}</td></tr>`).join('')}</tbody></table></div>`;}
function timeline(){return `<div class="timeline">${visible().map(r=>`<article class="timeline-row"><time>${r.time}</time><div><button class="row-title" id="time-${r.id}" data-record="${r.id}">${r.title}</button><p>${r.origin} / ${r.channel} / ${r.type}</p></div>${badge(r.status)}</article>`).join('')}</div>`;}
function recordInfo(r,compact=false){return `<p class="small muted">合成记录 / <span class="mono">${r.id}</span></p><h${compact?'2':'1'}>${esc(r.title)}</h${compact?'2':'1'}><div class="detail-meta">${badge(r.status)}<span class="muted small">示例日 11月26日 ${r.time}</span></div><div class="record-body">${r.text}</div><h2>来源与投递</h2><dl><div class="info-row"><dt>来源对象</dt><dd>${r.origin}</dd></div><div class="info-row"><dt>会话范围</dt><dd>${r.channel}</dd></div><div class="info-row"><dt>来源状态</dt><dd>合成授权样例</dd></div><div class="info-row"><dt>送达判定</dt><dd>${r.status==='结果未知'?'保留未知，不提供直接重发':r.status==='仅采集'?'没有生成助手消息':'合成回执，不是平台证明'}</dd></div></dl>${compact?'<div class="actions"><button data-action="full-detail">完整阅读</button></div>':''}`;}
function recordsPage(){let r=all.find(x=>x.id===state.selected)||visible()[0]||all[0];return `<div class="pagehead"><div><h1>${kind==='c'?'顺着时间，读懂发生的事。':'记录'}</h1><p>${kind==='b'?'左侧浏览，右侧阅读。切换记录，不丢掉当前查询。':kind==='c'?'先看来源，再看结果。未知的投递不被写成成功。':'从一条消息出发，查看来源、回复与实际投递。'}</p></div><span class="count">示例日 / 11月26日</span></div><div class="record-layout"><div class="record-list"><form class="searchline" id="search-form"><div class="query-grid"><label>查找内容<input id="search" value="${esc(state.queryDraft)}" placeholder="关键词或对象名称" autocomplete="off"></label><label>投递状态<select id="status-filter">${options(['全部状态','已送达','仅采集','结果未知'],state.filterDraft)}</select></label><label>时间范围<select aria-label="时间范围"><option>示例日</option></select></label><button class="primary" type="submit" ${state.busy?'disabled':''}>应用筛选</button></div></form><div class="applied"><span>已应用：${state.query?esc(state.query)+' / ':''}${state.filter}</span><button class="quiet-button" data-action="reset">重置条件</button></div>${state.feedback?`<div class="feedback error" role="status">${state.feedback}</div>`:''}${visible().length?recordTable()+timeline():'<div class="overview-summary"><h2>没有符合条件的记录</h2><p class="muted">试着更换关键词，或重置已应用的条件。</p></div>'}<footer class="pagefooter"><span class="small">第 ${state.page+1} 页 · 本页 ${visible().length} 条</span><div class="buttons"><button data-action="prev" ${state.page===0||state.busy?'disabled':''}>上一页</button><button data-action="next" ${(state.page+1)*4>=records().length||state.busy?'disabled':''}>${state.busy?'载入中…':'下一页'}</button></div></footer><div class="footer-note"><span>只显示已走到的页位，不推断总页数</span><button class="quiet-button" data-action="refresh">刷新本页</button></div><details class="fixture-control"><summary>原型演示选项</summary><label><input type="checkbox" id="fail-next" ${state.failNext?'checked':''}>模拟下一次翻页失败，观察原页是否保留</label></details></div><aside class="inspector" aria-label="记录详情">${recordInfo(r,true)}</aside></div>`;}
function detailPage(){const id=route().split('/')[1],r=all.find(x=>x.id===id)||all[0];return `<article class="detail-article"><button class="back" data-action="back-records">返回第 ${state.page+1} 页</button>${recordInfo(r)}</article>`;}
function settingsMenu(){return `<div class="settings-menu"><button class="${state.section==='conversation'?'on':''}" data-section="conversation">对话与预算</button><button class="${state.section==='bridge'?'on':''}" data-section="bridge">Bridge 实例</button><button data-route="diagnostics">诊断与备份</button></div>`;}
function readSettings(){return `<div class="sectionhead"><div><h2>对话与预算</h2><p>当前值 · 演示版本 8</p></div><button data-action="edit-settings">编辑设置</button></div>${Object.entries(labels).map(([k,label])=>`<div class="readrow"><div>${label}</div><div>${esc(state.baseline[k])}<p>${k==='budget'?'只演示配置结构，不对应真实计费':k==='style'?'作为同一组设置保存，提交前统一核对':'不因填写模型密钥而自动开启'}</p></div></div>`).join('')}<p class="muted small" style="margin-top:24px">设置先阅读，再编辑；未提交的变更不会被当成生效状态。</p>`;}
function editSettings(){const d=state.draft;return `<div class="sectionhead"><div><h2>编辑对话与预算</h2><p>基于演示版本 8，变更先进入草稿。</p></div></div><form id="settings-form"><div class="form-field"><label for="style">表达方式</label><select id="style" data-field="style">${options(['自然','简洁','温和'],d.style)}</select><p>只改变演示草稿，不调用模型。</p></div><div class="form-field"><label for="budget">每日预算上限（元）</label><input id="budget" type="number" min="1" max="1000" step="1" data-field="budget" value="${esc(d.budget)}"><p>示例字段用于展示统一核对；不会更改真实预算。</p></div><div class="form-field"><label for="proactive">主动场景</label><select id="proactive" data-field="proactive">${options(['关闭','开启'],d.proactive)}</select><p>演示配置，不触发任何主动任务。</p></div><div class="actions"><button class="primary" type="submit">核对全部变更</button><button type="button" data-action="cancel-edit">返回阅读，保留草稿</button></div></form>`;}
function reviewSettings(){let changes=Object.keys(labels).filter(k=>state.draft[k]!==state.baseline[k]);return `<div class="sectionhead"><div><h2>核对全部变更</h2><p>只有明确提交后才更新本页的合成值。</p></div></div>${changes.length?`<table class="review-table"><thead><tr><th>字段</th><th>原值</th><th>你的草稿</th></tr></thead><tbody>${changes.map(k=>`<tr><td>${labels[k]}</td><td>${state.baseline[k]}</td><td>${esc(state.draft[k])}</td></tr>`).join('')}</tbody></table>`:'<div class="feedback">当前没有变更，可以返回继续编辑。</div>'}${state.conflict?`<div class="conflict"><h3>表达方式存在并发更改</h3><p class="small muted">原值：自然；服务端新值：简洁。示例冲突，不自动覆盖。</p><label for="conflict-choice">为这个字段选择保留值</label><select id="conflict-choice"><option value="">请选择，不自动合并</option><option value="mine" ${state.choice==='mine'?'selected':''}>保留我的草稿：${esc(state.draft.style)}</option><option value="server" ${state.choice==='server'?'selected':''}>采用服务端新值：简洁</option></select></div>`:''}<div class="actions"><button class="primary" data-action="commit-demo" ${!changes.length||(state.conflict&&!state.choice)?'disabled':''}>仅提交演示草稿</button><button data-action="continue-edit">继续编辑</button></div>${!state.conflict?'<details class="fixture-control"><summary>原型演示选项</summary><button data-action="conflict-demo">模拟并发冲突</button></details>':''}`;}
function bridgeSettings(){return `<div class="sectionhead"><div><h2>Bridge 实例</h2><p>配置、运行与账号核验分别呈现。</p></div></div><section class="instance"><h3>本地 NapCat</h3><p class="muted small">合成实例 / <span class="mono">demo-napcat</span></p><div class="instance-state">${badge('配置已启用')}${badge('当前未就绪')}${badge('账号未核验')}</div><dl><div class="info-row"><dt>持有者</dt><dd>本实例尚未取得持有权</dd></div><div class="info-row"><dt>预期账号</dt><dd>演示账号甲</dd></div><div class="info-row"><dt>连接方式</dt><dd>本地正向 WebSocket</dd></div></dl><div class="actions"><button data-action="bridge-start">演示启动请求</button><button data-action="bridge-config">查看实例配置</button></div>${state.bridgeFeedback?`<div class="feedback error" role="status">${state.bridgeFeedback}</div>`:''}</section><p class="small muted">这里不提供“核验成功”按钮。账号核验来自实际后端返回；原型不连接后端。</p>`;}
function settingsPage(){return `<div class="pagehead"><div><h1>设置</h1><p>先确认当前值，再编辑。变更集中核对，不必逐个参数反复保存。</p></div><span class="count">合成配置 / 仅页面内存</span></div>${state.draft?`<div class="draftbar"><span>有一份未提交草稿，离开页面后仍保留。</span><button data-action="continue-edit">继续编辑</button></div>`:''}${state.draftNotice?`<div class="feedback" role="status">${state.draftNotice}</div>`:''}<div class="settings-layout">${settingsMenu()}<section class="settings-content">${state.section==='bridge'?bridgeSettings():state.mode==='edit'?editSettings():state.mode==='review'?reviewSettings():readSettings()}</section></div>`;}
function overviewPage(){return `<div class="pagehead"><div><h1>现在，先看哪里？</h1><p>原型的合成状态摘要。不连接真实服务，不用指标拼成仪表盘。</p></div></div><section class="overview-summary"><p class="lead">一个实例等待就绪。<br>一条投递结果尚未确认。</p><div class="overview-list"><button data-section="bridge">检查 Bridge<span>把运行、账号核验与实例配置分开</span></button><button data-route="records">阅读记录<span>从列表进入来源和实际投递详情</span></button><button data-route="settings">调整设置<span>先读当前值，再进入编辑和统一核对</span></button><button data-route="diagnostics">诊断与备份<span>保留入口，本轮不演示恢复操作</span></button></div></section>`;}
function placeholderPage(){const names={identities:'身份与关系',groups:'群与空间',memories:'记忆与资料',persona:'人格',extensions:'扩展',diagnostics:'诊断与备份'};return `<div class="pagehead"><div><h1>${names[route()]||'工作区'}</h1><p>该功能域在本方向中的导航位置。本轮尚未展开此页的具体设计。</p></div></div><div class="overview-summary"><h2>先选择整体方向，再深化其余页面</h2><p class="muted" style="margin:16px 0 24px">这不是已实现的功能。本轮可体验记录列表、详情返回、设置草稿核对与 Bridge 未就绪反馈。</p><button data-route="records">体验记录流程</button></div>`;}
function render(){const root=$('#content');const here=route();root.innerHTML=here==='records'?recordsPage():here.startsWith('record/')?detailPage():here==='settings'?settingsPage():here==='overview'?overviewPage():placeholderPage();$('#crumb').textContent=breadcrumb();document.querySelectorAll('[data-route]').forEach(btn=>{btn.removeAttribute('aria-current');if(btn.dataset.route===(here.startsWith('record/')?'records':here))btn.setAttribute('aria-current','page');});document.title=`${here==='settings'?'设置':'记录'} · bot-clotho 设计原型`;}
function go(where){if(route()===where)render();else location.hash=where;}
async function loadPage(next){if(state.busy)return;state.busy=true;state.feedback='';render();await new Promise(r=>setTimeout(r,400));if(state.failNext){state.failNext=false;state.feedback='这次加载失败，筛选、页位和原结果均保留。可在原页再次尝试。';}else{state.page=next;state.selected=visible()[0]?.id||all[0].id;}state.busy=false;render();}
document.addEventListener('submit',event=>{if(event.target.id==='search-form'){event.preventDefault();state.query=state.queryDraft.trim();state.filter=state.filterDraft;state.page=0;state.selected=visible()[0]?.id||all[0].id;state.feedback='';render();}else if(event.target.id==='settings-form'){event.preventDefault();state.mode='review';render();}});
document.addEventListener('input',event=>{if(event.target.id==='search')state.queryDraft=event.target.value;if(event.target.dataset.field)state.draft[event.target.dataset.field]=event.target.value;});
document.addEventListener('change',event=>{if(event.target.id==='status-filter')state.filterDraft=event.target.value;if(event.target.id==='fail-next')state.failNext=event.target.checked;if(event.target.id==='conflict-choice'){state.choice=event.target.value;render();}});
document.addEventListener('click',event=>{const b=event.target.closest('button');if(!b||b.disabled)return;if(b.dataset.route){$('#drawer').close();go(b.dataset.route);return;}if(b.dataset.section){state.section=b.dataset.section;state.mode='read';state.draftNotice='';go('settings');return;}if(b.dataset.record){state.selected=b.dataset.record;state.focus=b.id;state.scroll=scrollY;if(kind==='b'&&innerWidth>760){render();}else go('record/'+state.selected);return;}const action=b.dataset.action;
 if(action==='menu'){$('#drawer').showModal();return;}if(action==='close-menu'){$('#drawer').close();return;}
 if(action==='theme'){document.documentElement.dataset.theme=document.documentElement.dataset.theme==='dark'?'light':'dark';return;}
 if(action==='next')loadPage(state.page+1);if(action==='prev')loadPage(Math.max(0,state.page-1));if(action==='refresh')loadPage(state.page);
 if(action==='reset'){state.query='';state.queryDraft='';state.filter='全部状态';state.filterDraft='全部状态';state.page=0;state.feedback='';state.selected=all[0].id;render();}
 if(action==='full-detail'){state.scroll=scrollY;go('record/'+state.selected);}
 if(action==='back-records'){go('records');setTimeout(()=>{scrollTo(0,state.scroll);document.getElementById(state.focus)?.focus({preventScroll:true});},60);}
 if(action==='edit-settings'||action==='continue-edit'){state.section='conversation';state.draft||={...state.baseline};state.mode='edit';state.draftNotice='';go('settings');}
 if(action==='cancel-edit'){state.mode='read';render();}
 if(action==='conflict-demo'){state.conflict=true;state.choice='';render();}
 if(action==='commit-demo'){if(state.conflict&&!state.choice)return;if(state.choice==='server')state.draft.style='简洁';state.baseline={...state.draft};state.draft=null;state.mode='read';state.conflict=false;state.choice='';state.draftNotice='已更新本页合成值；没有写入真实配置或发送请求。';render();}
 if(action==='bridge-start'){state.bridgeFeedback='请求演示已返回，但实例未就绪：账号尚未核验。没有视为启动成功；本页未向任何服务发送请求。';render();}
 if(action==='bridge-config'){state.bridgeFeedback='配置阅读演示：模块 NapCat，正向 WebSocket，预期账号为演示账号甲。密钥内容不展示；配置页将在选定方向后深化。';render();}
});
window.addEventListener('hashchange',()=>{render();scrollTo(0,0);});
$('#drawer nav').innerHTML=navGroups();
$('#drawer').addEventListener('close',()=>$('#open-menu').focus());
render();
'''

for key, title, subtitle, theme in [('a','案卷工作台','完整子页，返回原处','light'),('b','对照工作区','一边浏览，一边核对','light'),('c','时间工作台','从发生顺序进入详情','dark')]:
    nav = '''<div class="nav-group"><p>运行与配置</p><button data-route="overview">概览</button><button data-route="settings">设置</button><button data-route="diagnostics">诊断与备份</button></div><div class="nav-group"><p>活动与对象</p><button data-route="records">记录</button><button data-route="identities">身份与关系</button><button data-route="groups">群与空间</button><button data-route="memories">记忆与资料</button></div><div class="nav-group"><p>人格与能力</p><button data-route="persona">人格</button><button data-route="extensions">扩展</button></div>'''
    html = f'''<!doctype html>
<html lang="zh-CN" data-theme="{theme}">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'; font-src 'none'; base-uri 'none'; form-action 'none'">
<title>{title} · bot-clotho 设计初稿</title>
<style>
{CSS}
</style>
</head>
<body data-direction="{key}">
<div class="demo-notice"><span>{key.upper()} / {title} · 设计演示 · 合成数据 · 不连接服务</span><span>{subtitle}</span></div>
<div class="shell">
<aside class="rail">
  <div class="brand">{LOGO}<span>bot-clotho</span></div>
  <div class="rail-intro"><h2>时间工作台</h2><p>从一条记录里，找到来源、状态与下一步。</p></div>
  <nav aria-label="主导航">{nav}</nav>
  <div class="rail-foot"><p>本地原型 / 未连接<br>思源宋体本机优先</p><button data-action="theme">切换明暗</button></div>
</aside>
<header class="global-top"><div class="brand">{LOGO}<span>bot-clotho</span></div><nav aria-label="工作区导航"><button data-route="overview">概览</button><button data-route="records">活动记录</button><button data-route="settings">设置</button><button data-route="diagnostics">诊断与备份</button><button data-action="menu">其他功能</button></nav><button data-action="theme">切换明暗</button></header>
<main class="workspace" id="main">
  <div class="topline"><button class="mobile-menu" data-action="menu" id="open-menu" aria-controls="drawer">菜单</button><div class="breadcrumb">工作区 <span>/</span><span id="crumb">记录</span></div><span class="small muted">本地设计初稿</span></div>
  <div id="content"></div>
</main>
</div>
<dialog class="mobile-drawer" id="drawer" aria-label="导航菜单"><div class="drawer-head"><div class="brand">{LOGO}bot-clotho</div><button data-action="close-menu">关闭</button></div><nav></nav><button data-action="theme">切换明暗</button></dialog>
<script>
{SCRIPT}
</script>
</body>
</html>
'''
    (ROOT / f'{key.upper()}-{title}.html').write_text(html, encoding='utf-8')
    print(key.upper(), len(html.splitlines()), len(html.encode('utf8')))
