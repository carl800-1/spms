/*
 * test_visibility_restore.js —— PDA 可见性变化后扫码结果恢复测试（v3.0.9）
 * 用可控定时器 / fetch / visibility 驱动 js/mobile.js 的 IIFE，验证：
 *   A 防抖定时器在后台被丢弃 → 回前台自动重放检索并显示结果
 *   B 检索请求在后台失败 → 回前台自动重试（pendingKw）
 *   C compositionend 丢失 → 回前台自愈 composing，再扫码可检索
 *   D 结果已显示后切后台回前台，结果仍在（不误清）
 *   E 焦点丢失时全局兜底仍有效（不被去重误伤）
 *   F 焦点在扫码框 + composing 悬挂 → 全局兜底接管（双重拦截修复）
 *   G 同码 800ms 内双路径触发只检索一次（去重）
 *   H 页面重载（进程回收）后从 session 恢复扫码结果
 *   I visibilitychange + pageshow 同帧到达只检索一次（恢复去重）
 * 运行：node test_visibility_restore.js
 */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let pass = 0, fail = 0;
function t(name, ok) {
  if (ok) { pass++; console.log('PASS ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

const SRC = path.join(__dirname, 'js', 'mobile.js');
const PART = { code: '1476', name: '气管接头', spec: 'PL16-04', location: '6-3-1-2', stock: 15 };

function makeEnv(opts) {
  opts = opts || {};
  let tid = 0;
  let clock = 1000000;                 // 可控时钟：模拟熄屏经过的秒数
  const RealDate = Date;
  function MockDate(...args) { return new RealDate(...args); }
  MockDate.now = () => clock;
  MockDate.parse = RealDate.parse; MockDate.UTC = RealDate.UTC;
  MockDate.prototype = RealDate.prototype;
  let timers = new Map();
  const calls = [];
  let fetchMode = 'ok';
  const docHandlers = {}, winHandlers = {};

  function makeEl(id, tag) {
    return {
      id, tagName: tag || 'INPUT', value: '',
      hidden: ['card', 'results', 'stkView', 'stkRun'].indexOf(id) >= 0,
      disabled: false, innerHTML: '', textContent: '', className: '', style: {}, handlers: {},
      addEventListener(ev, fn) { (this.handlers[ev] = this.handlers[ev] || []).push(fn); },
      removeEventListener() {}, appendChild() {}, focus() { doc.activeElement = this; },
      getAttribute() { return null; }, setAttribute() {},
      classList: { toggle() {}, add() {}, remove() {} },
      querySelectorAll() { return []; },
    };
  }
  const ids = ['scan','scanHint','login','loginErr','loginBtn','pin','loginVer','conn','app','card','empty',
    'pName','pCode','pSpec','pStock','pSafe','results','submit','qty','operator','opHint','opLabel','remark',
    'opList','recentList','toast','qtyMinus','qtyPlus','stkView','stkSetup','stkRun','stkNo','stkProgress',
    'stkLines','stkLoc','stkOp','stkStart','stkList','stkScan','stkHint','stkSubmit','stkBack'];
  const els = {};
  ids.forEach(id => els[id] = makeEl(id));
  els.scan.id = 'scan'; els.operator.id = 'operator'; els.qty.id = 'qty';
  els.remark.id = 'remark'; els.pin.id = 'pin';
  els.app.hidden = false;
  const body = makeEl('body', 'BODY');
  const doc = {
    readyState: 'complete', activeElement: els.scan, visibilityState: 'visible', body,
    getElementById(id) { return els[id] || null; },
    querySelectorAll() { return []; },
    addEventListener(ev, fn) { (docHandlers[ev] = docHandlers[ev] || []).push(fn); },
  };
  const sessionStore = opts.session || {};
  const storage = { store: { spmsMobileToken: 'tok' }, getItem(k) { return this.store[k] || null; }, setItem(k, v) { this.store[k] = v; }, removeItem(k) { delete this.store[k]; } };
  const sandbox = {
    document: doc, window: {}, localStorage: storage,
    sessionStorage: { get store() { return sessionStore; }, getItem(k) { return this.store[k] || null; }, setItem(k, v) { this.store[k] = v; }, removeItem(k) { delete this.store[k]; } },
    setInterval() { return 0; }, clearInterval() {},
    setTimeout(fn, ms) { const id = ++tid; timers.set(id, { fn, ms: ms || 0 }); return id; },
    clearTimeout(id) { timers.delete(id); },
    Date: MockDate, console, JSON, Math, String, Number, Array, Object, Promise, encodeURIComponent,
    parseFloat, isNaN, isFinite,
    fetch(p) {
      calls.push(p);
      let b = { ok: true };
      if (p === '/api/ping') b = { ok: true, version: '3.0.9' };
      else if (p.startsWith('/api/search')) {
        if (fetchMode === 'fail') return Promise.reject(new Error('Failed to fetch'));
        b = { ok: true, list: [PART] };
      } else if (p === '/api/operators' || p === '/api/staffs' || p === '/api/recent') b = { ok: true, list: [] };
      else if (p.startsWith('/api/stocktake/get')) b = { ok: true, doc: { id: 7, no: 'PD-X', status: 'doing', lines: [] } };
      return Promise.resolve({ status: 200, json() { return Promise.resolve(b); } });
    },
  };
  sandbox.window = {
    addEventListener(ev, fn) { (winHandlers[ev] = winHandlers[ev] || []).push(fn); },
    confirm() { return true; }
  };
  // mobile.js 用 window.X 暴露的极少，把 sandbox 自身作为 window 的属性桥接
  Object.assign(sandbox.window, { localStorage: sandbox.localStorage, sessionStorage: sandbox.sessionStorage });
  vm.createContext(sandbox);
  vm.runInContext(fs.readFileSync(SRC, 'utf-8'), sandbox);

  const tick = () => new Promise(r => setImmediate(r));
  async function bootUp() { for (let i = 0; i < 8; i++) await tick(); }
  function fire(el, ev, arg) { (el.handlers[ev] || []).forEach(fn => fn(arg || {})); }
  function fireDoc(ev, arg) { (docHandlers[ev] || []).forEach(fn => fn(arg || {})); }
  function fireWin(ev, arg) { (winHandlers[ev] || []).forEach(fn => fn(arg || {})); }
  async function runTimers(label, drop) {
    const batch = [...timers.entries()];
    timers.clear();
    if (drop) return;
    for (const [, t2] of batch) { try { t2.fn(); } catch (e) { console.log('timer err', e.message); } }
    for (let i = 0; i < 8; i++) await tick();
  }
  function setVisibility(v) { doc.visibilityState = v; fireDoc('visibilitychange', {}); }
  const cardShown = () => els.card.hidden === false && els.pName.textContent === '气管接头';
  const searchCalls = () => calls.filter(p => p.startsWith('/api/search'));

  return {
    els, doc, sandbox, sessionStore, bootUp, fire, fireDoc, fireWin, runTimers, setVisibility,
    cardShown, searchCalls, calls, timers, advance(ms) { clock += ms; },
    setFetch(m) { fetchMode = m; },
    typeScan(str, target) {
      const el = target || els.scan;
      el.value = str;
      fire(el, 'input', {});
    }
  };
}

(async () => {
  /* A：防抖定时器在后台丢失 → 回前台补检索 */
  {
    const e = makeEnv();
    await e.bootUp();
    e.typeScan('SPMS1|1476');
    await e.runTimers('防抖排队');
    const before = e.searchCalls().length;
    e.advance(2000);
    e.setVisibility('hidden');
    await e.runTimers('后台丢弃', true);
    e.setVisibility('visible');
    await e.runTimers('回前台', false);
    t('A 防抖丢失后回前台自动重放检索', e.cardShown() && e.searchCalls().length > before);
  }

  /* B：请求失败 → 回前台重试 */
  {
    const e = makeEnv();
    await e.bootUp();
    e.setFetch('fail');
    e.typeScan('SPMS1|1476');
    await e.runTimers('失败检索', false);
    t('B 后台请求失败时结果未显示', !e.cardShown());
    e.setFetch('ok');
    e.els.scan.value = '';                    // 模拟输入框被清空，只剩 pendingKw
    e.advance(2000);
    e.setVisibility('hidden');
    e.setVisibility('visible');
    await e.runTimers('回前台重试', false);
    t('B 回前台用 pendingKw 自动重试并显示', e.cardShown());
  }

  /* C：compositionend 丢失 → 回前台自愈 */
  {
    const e = makeEnv();
    await e.bootUp();
    e.fire(e.els.scan, 'compositionstart', {});
    e.setVisibility('hidden');
    e.setVisibility('visible');
    e.typeScan('SPMS1|1476');
    await e.runTimers('自愈后扫码', false);
    t('C 组合悬挂在回前台自愈，再扫码可显示', e.cardShown());
  }

  /* D：已显示结果切后台回前台不误清 */
  {
    const e = makeEnv();
    await e.bootUp();
    e.typeScan('SPMS1|1476');
    await e.runTimers('首次检索', false);
    const shown = e.cardShown();
    e.advance(2000);
    e.setVisibility('hidden');
    e.setVisibility('visible');
    await e.runTimers('回前台', false);
    t('D 已显示结果在回前台后仍在', shown && e.cardShown());
  }

  /* E：焦点丢失时全局兜底仍有效 */
  {
    const e = makeEnv();
    await e.bootUp();
    const before = e.searchCalls().length;
    e.doc.activeElement = e.doc.body;
    for (const ch of 'SPMS1|1476') e.fireDoc('keydown', { key: ch, target: e.doc.body, preventDefault() {} });
    e.fireDoc('keydown', { key: 'Enter', target: e.doc.body, preventDefault() {} });
    await e.runTimers('全局兜底', false);
    t('E 焦点丢失时全局兜底正常检索', e.cardShown() && e.searchCalls().length > before);
  }

  /* F：焦点在扫码框 + composing 悬挂 → 全局兜底接管 */
  {
    const e = makeEnv();
    await e.bootUp();
    e.fire(e.els.scan, 'compositionstart', {});
    e.doc.activeElement = e.els.scan;
    e.els.scan.value = '';
    for (const ch of 'SPMS1|1476') e.fireDoc('keydown', { key: ch, target: e.els.scan, preventDefault() {} });
    e.fireDoc('keydown', { key: 'Enter', target: e.els.scan, preventDefault() {} });
    await e.runTimers('双重拦截修复', false);
    t('F 组合悬挂时全局兜底接管扫码框', e.cardShown());
  }

  /* G：同码 800ms 内双路径只检索一次 */
  {
    const e = makeEnv();
    await e.bootUp();
    const before = e.searchCalls().length;
    e.typeScan('SPMS1|1476');
    await e.runTimers('首条路径', false);
    const afterFirst = e.searchCalls().length - before;
    e.typeScan('SPMS1|1476');
    await e.runTimers('重复路径', false);
    t('G 同码短时间内不重复检索', e.searchCalls().length - before === afterFirst);
  }

  /* H：页面重载 → session 恢复扫码结果 */
  {
    const e = makeEnv({ session: { spmsMobileSession: JSON.stringify({
      type: 'out', part: PART, pendingKw: '', searchResults: null, stkDocId: 0
    }) } });
    await e.bootUp();
    t('H 重载后从 session 恢复扫码卡片', e.cardShown());
  }

  /* I：visibilitychange + pageshow 同帧到达只检索一次 */
  {
    const e = makeEnv();
    await e.bootUp();
    e.typeScan('SPMS1|1476');
    await e.runTimers('首次检索', false);
    const before = e.searchCalls().length;
    e.advance(2000);
    e.setVisibility('hidden');
    e.setVisibility('visible');
    e.fireWin('pageshow', {});
    await e.runTimers('双事件恢复', false);
    t('I 双生命周期事件只触发一次检索', e.searchCalls().length - before <= 1);
  }

  console.log('\nRESULT: ' + pass + ' pass / ' + fail + ' fail');
  process.exit(fail ? 1 : 0);
})();
