/* ============================================================
 * mobile.js — PDA 移动端页面逻辑
 * 只与 mobile-server.js 的 /api/* 交互，不直接接触数据文件。
 * 扫码场景：PDA 扫描引擎以「键盘输出」方式把编号打进 #scan 并回车，
 *          因此 #scan 始终自动聚焦，回车即检索。
 * ============================================================ */
(function () {
  'use strict';

  var TOKEN_KEY = 'spmsMobileToken';
  /* v3.0.9：把「当前扫码结果 / 待检索关键字 / 当前单据」镜像到 sessionStorage。
   * PDA 熄屏久了 Android WebView 可能回收进程，回前台等于页面重载——内存态全丢，
   * 只有从 session 恢复才能做到「不用手动刷新也能看到上一次的扫码结果」。 */
  var SESSION_KEY = 'spmsMobileSession';
  var state = {
    token: '', type: 'out', part: null, staffs: [], stkDoc: null,
    pendingKw: '',            /* 检索已发起但未成功渲染的关键字：回前台重试 */
    searchResults: null,      /* 多结果列表：回前台重绘，避免只剩「等待扫码…」 */
    stkDocId: 0               /* 盘点单 id：页面重载后按 id 重新拉取 */
  };
  var composing = false;      /* IME 组合状态（模块级，回前台可强制收尾） */
  var composingTimer = null;  /* 组合悬挂看门狗 */
  var lastRestoreAt = 0;      /* 可见性恢复去重：visibilitychange + pageshow 可能同帧到达 */
  var lastScanAt = 0;         /* 全局兜底与 input 流的去重窗口 */
  var lastScanCode = '';      /* 最近一次处理过的码，防止同一码被两条路径重复检索 */

  var $ = function (id) { return document.getElementById(id); };

  /* ---------------- 会话状态镜像（P1） ---------------- */
  function saveSession() {
    try {
      sessionStorage.setItem(SESSION_KEY, JSON.stringify({
        type: state.type,
        part: state.part || null,
        pendingKw: state.pendingKw || '',
        searchResults: state.searchResults || null,
        stkDocId: (state.stkDoc && state.stkDoc.id) || state.stkDocId || 0
      }));
    } catch (e) { /* session 不可用不影响主流程 */ }
  }
  function restoreSession() {
    try {
      var raw = sessionStorage.getItem(SESSION_KEY);
      if (!raw) return;
      var s = JSON.parse(raw);
      if (!s || typeof s !== 'object') return;
      state.pendingKw = s.pendingKw || '';
      state.searchResults = s.searchResults || null;
      state.stkDocId = Number(s.stkDocId) || 0;
      if (s.type) state.type = s.type;
      if (s.part) state.part = s.part;
      /* 类型 / 单据需要走渲染函数才能生效，放在 boot 之后由调用方触发 */
    } catch (e) { /* 坏数据直接忽略 */ }
  }

  var toastTimer = null;
  function toast(msg, type) {
    var t = $('toast');
    t.textContent = msg;
    t.className = 'toast' + (type ? ' ' + type : '');
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, 2600);
  }
  function hint(msg, cls) {
    var el = $('scanHint');
    el.textContent = msg || '扫码枪扫一下自动检索，回车也可查询';
    el.className = 'scan-hint' + (cls ? ' ' + cls : '');
  }

  /* ---------------- 网络 ---------------- */
  function api(path, opts) {
    opts = opts || {};
    var headers = {};
    if (state.token) headers['x-spms-token'] = state.token;
    if (opts.body) headers['Content-Type'] = 'application/json';
    return fetch(path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store'
    }).then(function (res) {
      return res.json().catch(function () {
        return { ok: false, error: '服务返回异常（HTTP ' + res.status + '）' };
      }).then(function (j) { j._status = res.status; return j; });
    }).catch(function () {
      throw new Error('无法连接电脑端服务，请确认在同一网络且电脑端程序已运行');
    });
  }

  function requireLogin(msg) {
    state.token = '';
    localStorage.removeItem(TOKEN_KEY);
    showLogin(msg || '');
  }

  /* ---------------- 登录 ---------------- */
  function showLogin(msg) {
    $('login').style.display = 'flex';
    $('app').hidden = true;
    $('loginErr').textContent = msg || '';
    setTimeout(function () { $('pin').focus(); }, 150);
  }
  function hideLogin() {
    $('login').style.display = 'none';
    $('app').hidden = false;
    setTimeout(function () { $('scan').focus(); }, 100);
  }
  function doLogin() {
    var pin = $('pin').value.trim();
    if (!/^\d{4}$/.test(pin)) { $('loginErr').textContent = '请输入 4 位数字 PIN'; return; }
    $('loginBtn').disabled = true;
    api('/api/login', { method: 'POST', body: { pin: pin } }).then(function (j) {
      $('loginBtn').disabled = false;
      if (!j.ok) { $('loginErr').textContent = j.error || '登录失败'; return; }
      state.token = j.token;
      localStorage.setItem(TOKEN_KEY, j.token);
      $('pin').value = '';
      hideLogin();
      boot();
    }).catch(function (e) {
      $('loginBtn').disabled = false;
      $('loginErr').textContent = e.message;
    });
  }

  /* ---------------- 连接状态 ---------------- */
  function ping() {
    return api('/api/ping').then(function (j) {
      var c = $('conn');
      if (j && j.ok) {
        c.textContent = '● 已连接';
        c.className = 'conn';
        if (j.version) $('loginVer').textContent = 'v' + j.version;
      }
      return j;
    }).catch(function () {
      var c = $('conn');
      c.textContent = '● 已断开';
      c.className = 'conn off';
    });
  }

  /* ---------------- 备件卡片 ---------------- */
  function showPart(p) {
    state.part = p;
    state.pendingKw = '';
    state.searchResults = null;
    saveSession();
    $('pName').textContent = p.name || '—';
    $('pCode').textContent = p.code || '—';
    $('pSpec').textContent = [p.spec, p.location ? '库位 ' + p.location : ''].filter(Boolean).join(' · ') || '—';
    $('pStock').textContent = p.stock;
    $('pStock').className = 'metric-value' + (Number(p.stock) <= 0 ? ' low' : '');
    $('pSafe').textContent = p.safeStock;
    $('card').hidden = false;
    $('empty').hidden = true;
    $('results').hidden = true;
    $('submit').disabled = false;
    hint('✓ 已选中：' + p.name + (p.location ? ' ｜ 库位 ' + p.location : ''), 'ok');
  }
  function clearPart() {
    state.part = null;
    state.pendingKw = '';
    state.searchResults = null;
    saveSession();
    $('card').hidden = true;
    $('empty').hidden = false;
    $('results').hidden = true;
    $('submit').disabled = true;
  }

  function showResults(list) {
    state.part = null;
    state.pendingKw = '';
    state.searchResults = list;
    saveSession();
    var box = $('results');
    box.innerHTML = '<div class="results-title">匹配到 ' + list.length + ' 个备品，请点选</div>' +
      list.map(function (p, i) {
        return '<div class="result-item" data-i="' + i + '">' +
          '<div class="result-main"><div class="result-name">' + esc(p.name) + '</div>' +
          '<div class="result-sub">' + esc(p.code) + (p.spec ? ' · ' + esc(p.spec) : '') + (p.location ? ' · ' + esc(p.location) : '') + '</div></div>' +
          '<div class="result-stock">' + p.stock + '</div></div>';
      }).join('');
    box.hidden = false;
    $('card').hidden = true;
    $('empty').hidden = true;
    Array.prototype.forEach.call(box.querySelectorAll('.result-item'), function (el) {
      el.onclick = function () {
        var p = list[Number(el.getAttribute('data-i'))];
        if (p) showPart(p);
      };
    });
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /* ---------------- 检索 ---------------- */
  var searchTimer = null;
  function search(skipDup) {
    clearTimeout(searchTimer);
    var kw = $('scan').value.trim();
    if (!kw) { clearPart(); hint('', ''); return; }
    /* 去重：同一码在 800ms 内已被另一条路径检索过就不再重复请求。
     * 回前台补偿传 skipDup=true 强制重试，不受此窗口限制。 */
    var st = Date.now();
    if (!skipDup && kw === lastScanCode && st - lastScanAt < 800) return;
    lastScanCode = kw; lastScanAt = st;
    /* 发起检索即记 pending：只要没有成功渲染出卡片/列表，回前台就要自动重试 */
    state.pendingKw = kw;
    saveSession();
    api('/api/search?kw=' + encodeURIComponent(kw)).then(function (j) {
      if (j._status === 401) return requireLogin();
      if (!j.ok) { hint(j.error || '检索失败', 'err'); return; }  /* 保留 pending，回前台重试 */
      if (!j.list.length) {
        clearPart();                                              /* 明确「查无此件」也是终态，清 pending */
        hint('未找到匹配「' + kw + '」的备品', 'err');
        return;
      }
      if (j.list.length === 1) { showPart(j.list[0]); return; }
      showResults(j.list);
      hint('匹配到 ' + j.list.length + ' 个备品，请点选', '');
    }).catch(function (e) {
      hint(e.message, 'err');                                     /* 网络失败保留 pending，回前台重试 */
    });
  }

  /* ---------------- 提交 ---------------- */
  function submit() {
    if (!state.part) { toast('请先扫码或检索备品', 'err'); return; }
    var qty = parseFloat($('qty').value);
    resolveOpField();                       /* 输的是工号则换成姓名，输入框与流水保持一致 */
    var op = $('operator').value.trim();
    if (!(qty > 0)) { toast('数量必须大于 0', 'err'); $('qty').focus(); return; }
    if (!op) { toast(state.type === 'out' ? '请填写领用人' : '请填写经办人', 'err'); $('operator').focus(); return; }

    var btn = $('submit');
    btn.disabled = true;
    api('/api/tx', {
      method: 'POST',
      body: {
        type: state.type,
        code: state.part.code,
        quantity: qty,
        operator: op,
        remark: $('remark').value.trim()
      }
    }).then(function (j) {
      btn.disabled = false;
      if (j._status === 401) return requireLogin();
      if (!j.ok) {
        toast(j.error || '提交失败', 'err');
        btn.disabled = false;
        return;
      }
      toast((state.type === 'out' ? '出库成功' : '入库成功') + '：' + j.part.name + ' × ' + qty, 'ok');
      resetForNext();
      loadRecent();
      loadOperators();
    }).catch(function (e) {
      btn.disabled = false;
      toast(e.message, 'err');
    });
  }

  function resetForNext() {
    $('scan').value = '';
    $('qty').value = '1';
    $('remark').value = '';
    clearPart();
    hint('', '');
    setTimeout(function () { $('scan').focus(); }, 50);
  }

  /* ---------------- 初始数据 ---------------- */
  function loadOperators() {
    Promise.all([api('/api/operators'), api('/api/staffs')]).then(function (rs) {
      var ops = (rs[0] && rs[0].ok && Array.isArray(rs[0].list)) ? rs[0].list : [];
      var sf = (rs[1] && rs[1].ok && Array.isArray(rs[1].list)) ? rs[1].list : [];
      state.staffs = sf;
      var seen = {};
      var opts = [];
      /* 档案：姓名与工号都能作为候选（输工号 → 选中后由 resolveOpField 换成姓名） */
      sf.forEach(function (s) {
        if (!s || !s.name) return;
        var key = String(s.name).toLowerCase();
        if (!seen[key]) { seen[key] = 1; opts.push('<option value="' + esc(s.name) + '"></option>'); }
        if (s.no) opts.push('<option value="' + esc(s.no) + '"></option>');
      });
      ops.forEach(function (n) {
        if (!n) return;
        var key = String(n).toLowerCase();
        if (seen[key]) return;
        seen[key] = 1;
        opts.push('<option value="' + esc(n) + '"></option>');
      });
      $('opList').innerHTML = opts.join('');
    }).catch(function () { /* 忽略 */ });
  }

  /* 按工号查档案（忽略大小写与空格） */
  function findStaffByNo(v) {
    var q = String(v || '').trim().replace(/\s+/g, '').toUpperCase();
    if (!q) return null;
    for (var i = 0; i < state.staffs.length; i++) {
      var no = String(state.staffs[i].no || '').trim().replace(/\s+/g, '').toUpperCase();
      if (no && no === q) return state.staffs[i];
    }
    return null;
  }
  function findStaffByName(v) {
    var q = String(v || '').trim().toLowerCase();
    if (!q) return null;
    for (var i = 0; i < state.staffs.length; i++) {
      if (String(state.staffs[i].name || '').toLowerCase() === q) return state.staffs[i];
    }
    return null;
  }
  /* 输入框里的工号 → 换成姓名（下方显示工号徽标）；输姓名则只补工号提示 */
  function resolveOpField() {
    var el = $('operator');
    var box = $('opHint');
    if (!el || !box) return;
    var v = el.value.trim();
    if (!v) { box.hidden = true; return; }
    var hit = findStaffByNo(v);
    if (hit) {
      el.value = hit.name;
      box.textContent = '工号 ' + hit.no + ' · ' + hit.name;
      box.hidden = false;
      return;
    }
    var byName = findStaffByName(v);
    if (byName && byName.no) {
      box.textContent = '工号 ' + byName.no;
      box.hidden = false;
    } else {
      box.hidden = true;
    }
  }

  function loadRecent() {
    api('/api/recent?limit=6').then(function (j) {
      if (!j.ok) return;
      var box = $('recentList');
      if (!j.list.length) { box.innerHTML = '<div class="recent-item">暂无记录</div>'; return; }
      box.innerHTML = j.list.map(function (t) {
        var isOut = t.type === 'out';
        return '<div class="recent-item"><div><div>' + esc(t.partName) + ' · ' + esc(t.partCode) + '</div>' +
          '<div class="rt-sub">' + fmt(t.time) + ' · ' + esc(t.operatorLabel || t.operator || '-') + '</div></div>' +
          '<div class="rt-qty ' + (isOut ? 'rt-out' : 'rt-in') + '">' + (isOut ? '−' : '+') + t.quantity + '</div></div>';
      }).join('');
    }).catch(function () { /* 忽略 */ });
  }

  function fmt(ms) {
    if (!ms) return '';
    var d = new Date(Number(ms));
    var p = function (n) { return String(n).padStart(2, '0'); };
    return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }

  /* ---------------- 视图 ---------------- */
  function setType(type) {
    state.type = type;
    saveSession();
    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
      b.classList.toggle('active', b.getAttribute('data-type') === type);
    });
    /* 盘点（v3.0.8）：整段出入库表单隐藏，切换到盘点单界面 */
    if (document.body && document.body.classList) document.body.classList.toggle('mode-stocktake', type === 'stocktake');
    var view = $('stkView');
    if (view) view.hidden = type !== 'stocktake';
    if (type === 'stocktake') {
      var run = $('stkRun'), setup = $('stkSetup');
      if (run) run.hidden = !state.stkDoc;
      if (setup) setup.hidden = !!state.stkDoc;
      if (!state.stkDoc) { loadLocations(); loadStocktakeList(); }
      setTimeout(function () {
        var el = state.stkDoc ? $('stkScan') : $('stkOp');
        if (el) el.focus();
      }, 50);
      return;
    }
    $('opLabel').textContent = type === 'out' ? '领用人 *' : '经办人 *';
    $('submit').textContent = type === 'out' ? '确认出库' : '确认入库';
    $('operator').placeholder = type === 'out' ? '领用人姓名或工号' : '经办人姓名或工号';
    setTimeout(function () { $('scan').focus(); }, 50);
  }

  /* ============================================================
   * 盘点（v3.0.8）：建单 → 逐件扫码录实盘 → 提交复核
   * 与桌面 / 电脑网页版共用同一张盘点单，中途换端也能续盘。
   * ============================================================ */
  function stkHintMsg(msg, cls) {
    var el = $('stkHint');
    if (!el) return;
    el.textContent = msg || '扫到码后会自动定位到对应备品，输入实盘数即可';
    el.className = 'scan-hint' + (cls ? ' ' + cls : '');
  }
  function loadLocations() {
    api('/api/locations').then(function (j) {
      if (j._status === 401) return requireLogin();
      if (!j.ok) return;
      var sel = $('stkLoc');
      if (!sel) return;
      var old = sel.value;
      var list = j.list || [];
      sel.innerHTML = list.map(function (x) {
        return '<option value="' + esc(x.location) + '">' + esc(x.location) + '（' + x.count + ' 项）</option>';
      }).join('') || '<option value="*">全部库位</option>';
      if (old) sel.value = old;
    }).catch(function () { /* 忽略：下次切换会重试 */ });
  }
  function loadStocktakeList() {
    api('/api/stocktake/list').then(function (j) {
      if (j._status === 401) return requireLogin();
      var box = $('stkList');
      if (!box) return;
      var list = (j.list || []).filter(function (d) { return d.status === 'doing'; });
      box.innerHTML = list.length ? list.map(function (d) {
        return '<div class="stk-item"><div><div>' + esc(d.no) + '</div><div class="stk-sub">' +
          esc(d.location === '*' ? '全部库位' : d.location) + ' · ' + esc(d.operator || '—') +
          ' · ' + d.count + '/' + d.total + '</div></div><button class="sl-save" data-id="' + d.id + '">继续</button></div>';
      }).join('') : '<div class="stk-sub">暂无进行中的盘点单</div>';
      Array.prototype.forEach.call(box.querySelectorAll('button[data-id]'), function (b) {
        b.onclick = function () { openStocktake(Number(b.getAttribute('data-id'))); };
      });
    }).catch(function () { /* 忽略 */ });
  }
  function startStocktake() {
    var loc = $('stkLoc').value;
    var op = $('stkOp').value.trim();
    if (!op) { toast('请填写盘点人', 'err'); return; }
    var btn = $('stkStart');
    btn.disabled = true;
    api('/api/stocktake/start', { method: 'POST', body: { location: loc, operator: op } }).then(function (j) {
      btn.disabled = false;
      if (j._status === 401) return requireLogin();
      if (!j.ok) { toast(j.error || '建单失败', 'err'); return; }
      state.stkDoc = j.doc;
      state.stkDocId = j.doc.id;
      saveSession();
      showStkRun();
      toast('已建单 ' + j.doc.no + '，共 ' + j.doc.lines.length + ' 项', 'ok');
    }).catch(function (e) { btn.disabled = false; toast(e.message, 'err'); });
  }
  function showStkRun() {
    $('stkSetup').hidden = true;
    $('stkRun').hidden = false;
    renderStkLines();
    setTimeout(function () { $('stkScan').focus(); }, 60);
  }
  function openStocktake(id) {
    api('/api/stocktake/get?id=' + id).then(function (j) {
      if (j._status === 401) return requireLogin();
      if (!j.ok) { toast(j.error || '打开盘点单失败', 'err'); return; }
      state.stkDoc = j.doc;
      state.stkDocId = j.doc.id;
      saveSession();
      if (state.type !== 'stocktake') setType('stocktake');
      else showStkRun();
    }).catch(function (e) { toast(e.message, 'err'); });
  }
  function renderStkLines() {
    var doc = state.stkDoc;
    if (!doc || !$('stkLines')) return;
    $('stkNo').textContent = doc.no + (doc.status === 'done' ? '（已完成）' : '');
    var lines = doc.lines || [];
    var done = lines.filter(function (l) { return l.actual != null; }).length;
    $('stkProgress').textContent = done + ' / ' + lines.length;
    $('stkLines').innerHTML = lines.map(function (l) {
      var d = l.actual == null ? null : Number(l.diff || 0);
      var cls = d == null ? '' : (d > 0 ? 'plus' : (d < 0 ? 'minus' : ''));
      var label = d == null ? '—' : ((d > 0 ? '+' : '') + d);
      return '<div class="stk-line" data-part="' + l.partId + '">' +
        '<div class="sl-top"><span>' + esc(l.code) + '</span><span>' + esc(l.name) + '</span></div>' +
        '<div class="sl-sub">' + esc(l.spec || '') + (l.unit ? ' · ' + esc(l.unit) : '') + '</div>' +
        '<div class="sl-row"><input class="sl-qty" type="number" min="0" step="any" inputmode="decimal" data-part="' + l.partId +
        '" value="' + (l.actual == null ? '' : l.actual) + '"' + (doc.status === 'done' ? ' disabled' : '') + ' />' +
        '<span class="sl-sys">系统 ' + l.systemStock + '</span><span class="sl-diff ' + cls + '">' + label + '</span>' +
        (doc.status === 'done' ? '' : '<button class="sl-save" data-save="' + l.partId + '">保存</button>') + '</div></div>';
    }).join('') || '<div class="stk-sub">本单没有明细</div>';
    Array.prototype.forEach.call($('stkLines').querySelectorAll('input.sl-qty'), function (inp) {
      var id = Number(inp.getAttribute('data-part'));
      inp.oninput = function () {
        var row = inp.parentNode ? inp.parentNode.parentNode : null;
        var diffEl = row ? row.querySelector('.sl-diff') : null;
        if (!diffEl) return;
        var line = lines.filter(function (l) { return l.partId === id; })[0];
        var v = parseFloat(inp.value);
        var d2 = (isFinite(v) && line) ? v - Number(line.systemStock) : null;
        diffEl.textContent = d2 == null ? '—' : ((d2 > 0 ? '+' : '') + d2);
        diffEl.className = 'sl-diff ' + (d2 == null ? '' : (d2 > 0 ? 'plus' : (d2 < 0 ? 'minus' : '')));
      };
      inp.onchange = function () { saveStkLine(id, inp.value); };
    });
    Array.prototype.forEach.call($('stkLines').querySelectorAll('button[data-save]'), function (b) {
      b.onclick = function () {
        var id = Number(b.getAttribute('data-save'));
        var inputs = $('stkLines').querySelectorAll('input[data-part="' + id + '"]');
        saveStkLine(id, inputs.length ? inputs[0].value : '');
      };
    });
  }
  function saveStkLine(partId, raw) {
    var doc = state.stkDoc;
    if (!doc || doc.status !== 'doing') return;
    raw = String(raw == null ? '' : raw).trim();
    if (!raw) { toast('实盘数为空未保存；盘为 0 请填 0', 'err'); return; }
    var q = parseFloat(raw);
    if (!isFinite(q) || q < 0) { toast('实盘数必须是非负数字', 'err'); return; }
    api('/api/stocktake/actual', {
      method: 'POST',
      body: { id: doc.id, partId: partId, quantity: q, operator: doc.operator }
    }).then(function (j) {
      if (j._status === 401) return requireLogin();
      if (!j.ok) { toast(j.error || '保存失败', 'err'); return; }
      var line = doc.lines.filter(function (l) { return l.partId === partId; })[0];
      if (line) { line.actual = q; line.diff = q - Number(line.systemStock); }
      renderStkLines();
      toast('已保存 ' + (line ? line.code : ''), 'ok');
    }).catch(function (e) { toast(e.message, 'err'); });
  }
  function stkScanCode() {
    var el = $('stkScan');
    var doc = state.stkDoc;
    if (!el || !doc) return;
    var kw = el.value.trim();
    if (!kw) return;
    var lines = doc.lines || [];
    var hit = null;
    try { hit = ScanCore.findPart(lines, kw); } catch (e) { hit = null; }
    if (!hit) hit = lines.filter(function (l) {
      return String(l.code).indexOf(kw) >= 0 || String(l.name).indexOf(kw) >= 0;
    })[0];
    el.value = '';
    if (!hit) { stkHintMsg('本单中没有「' + kw + '」', 'err'); return; }
    var row = $('stkLines').querySelector('.stk-line[data-part="' + hit.partId + '"]');
    if (row && row.scrollIntoView) row.scrollIntoView({ block: 'center' });
    var inp = row ? row.querySelector('input.sl-qty') : null;
    if (inp && !inp.disabled) { inp.focus(); inp.select(); }
    Array.prototype.forEach.call($('stkLines').querySelectorAll('.stk-line'), function (r) {
      if (r.classList && r.classList.remove) r.classList.remove('focus');
    });
    if (row && row.classList) row.classList.add('focus');
    stkHintMsg('✓ 已定位：' + hit.name + ' · ' + hit.code, 'ok');
  }
  function submitStocktake() {
    var doc = state.stkDoc;
    if (!doc || doc.status !== 'doing') return;
    var miss = (doc.lines || []).filter(function (l) { return l.actual == null; }).length;
    var msg = '确认提交盘点单 ' + doc.no + '？提交后校正库存且不可撤销。';
    if (miss) msg = '还有 ' + miss + ' 项未盘（按系统库存保留、不写流水）。\n\n' + msg;
    if (!window.confirm(msg)) return;
    var btn = $('stkSubmit');
    btn.disabled = true;
    api('/api/stocktake/submit', {
      method: 'POST', body: { id: doc.id, operator: doc.operator, reviewer: '' }
    }).then(function (j) {
      btn.disabled = false;
      if (j._status === 401) return requireLogin();
      if (!j.ok) { toast(j.error || '提交失败', 'err'); return; }
      state.stkDoc = null;
      state.stkDocId = 0;
      saveSession();
      $('stkRun').hidden = true;
      $('stkSetup').hidden = false;
      loadStocktakeList();
      toast(j.no + ' 已提交：盈 ' + j.summary.plus + ' / 亏 ' + j.summary.minus, 'ok');
    }).catch(function (e) { btn.disabled = false; toast(e.message, 'err'); });
  }

  /* ============================================================
   * v3.0.9 回前台补偿（P0 + P1）
   * 熄屏/切后台回来时，以下几件事都可能已经损坏：
   *   - 600ms 防抖定时器被后台节流丢弃（码已键入但从未检索）
   *   - 检索 fetch 被 WebView 取消（保留 pendingKw 以便重试）
   *   - IME compositionend 丢失导致 composing 永久为 true
   *   - WebView 进程被回收，页面重载、内存态全丢（session 镜像恢复）
   * 统一在此收口，visibilitychange 与 pageshow 共用，并做时间窗去重。
   * ============================================================ */
  function restoreOnVisible(force) {
    if ($('app').hidden) return;
    var now = Date.now();
    if (!force && now - lastRestoreAt < 300) return;
    lastRestoreAt = now;

    /* 1) 自愈悬挂的 IME 组合状态 */
    composing = false;
    clearTimeout(composingTimer);
    composingTimer = null;

    /* 2) 视图类型与 DOM 对齐（页面重载时 state.type 来自 session） */
    setType(state.type);

    if (state.type === 'stocktake') {
      /* 3) 盘点模式：进程回收后按 id 重新拉取单据；否则重绘明细并重试扫码定位 */
      if (!state.stkDoc && state.stkDocId) {
        api('/api/stocktake/get?id=' + state.stkDocId).then(function (j) {
          if (j._status === 401) return requireLogin();
          if (j.ok && j.doc) {
            state.stkDoc = j.doc;
            showStkRun();
            saveSession();
          } else { state.stkDocId = 0; saveSession(); }
        }).catch(function () { /* 下次回前台再试 */ });
      } else if (state.stkDoc) {
        renderStkLines();
        var skw = $('stkScan') && $('stkScan').value.trim();
        if (skw) stkScanCode();
      }
      return;
    }

    /* 4) 出入库模式：防抖定时器可能已丢，直接按当前输入框内容重新检索 */
    clearTimeout(searchTimer);
    var kw = $('scan') && $('scan').value.trim();
    if (kw) {
      search(true);                             /* 强制重试：防抖定时器已丢，且不去重 */
      return;
    }
    /* 输入框被清空但上次检索未完成：回填 pending 关键字重试 */
    if (state.pendingKw) {
      $('scan').value = state.pendingKw;
      search(true);
      return;
    }
    /* 结果已经拿到但 DOM 被重置：按内存/session 状态重绘 */
    if (state.part && $('card') && $('card').hidden) {
      showPart(state.part);
      return;
    }
    if (state.searchResults && $('results') && $('results').hidden) {
      showResults(state.searchResults);
    }
  }

  function boot() {
    setType(state.type);
    loadOperators();
    loadRecent();
    ping();
    setInterval(function () {
      if (document.visibilityState === 'visible') ping();
    }, 30000);
  }

  /* ---------------- 事件绑定 ---------------- */
  function bind() {
    $('loginBtn').onclick = doLogin;
    $('pin').addEventListener('keydown', function (e) { if (e.key === 'Enter') doLogin(); });

    /* 输入法(IME)保护：PDA 的 Android 浏览器若激活中文输入法，扫码枪键入的
     * 内容会先进组合输入状态，此时 input.value 为空 / 不完整，600ms 防抖触发
     * 检索时会拿到空关键字 → 界面静默恢复「等待扫码…」，看起来像「扫不出」。
     * v3.0.9：组合状态改为模块级，并加 2s 看门狗——熄屏/切后台时 compositionend
     * 可能永远不派发，composing 永久为 true 会让 input 与全局兜底双重失效，
     * 以前只能刷新页面恢复；现在超时自动收尾并触发检索。 */
    function endCompose() {
      if (!composing) return;
      composing = false;
      clearTimeout(composingTimer);
      composingTimer = null;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(search, 80);
    }
    $('scan').addEventListener('compositionstart', function () {
      composing = true;
      clearTimeout(composingTimer);
      composingTimer = setTimeout(function () {
        if (!composing) return;
        composing = false;
        composingTimer = null;
        if ($('scan').value.trim()) { clearTimeout(searchTimer); search(); }
      }, 2000);
    });
    $('scan').addEventListener('compositionend', endCompose);
    $('scan').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (composing) return;                 /* 组合悬挂时交给全局兜底接管 */
        clearTimeout(searchTimer);
        search();
      }
    });
    $('scan').addEventListener('input', function () {
      if (composing) return;
      clearTimeout(searchTimer);
      var v = $('scan').value.trim();
      if (!v) { clearPart(); hint('', ''); return; }
      searchTimer = setTimeout(search, 600);
    });

    /* 失焦自愈：#scan 失焦后扫码枪键入会直接打到页面上（界面停在「等待扫码…」
     * 毫无反应，重进页面才能恢复）。焦点落在其它输入控件时不抢焦点；落空则拉回。 */
    $('scan').addEventListener('blur', function () {
      setTimeout(function () {
        var ae = document.activeElement;
        if (ae && (ae.id === 'scan' || ae.id === 'operator' || ae.id === 'qty' ||
                   ae.id === 'remark' || ae.id === 'pin')) return;
        try { $('scan').focus(); } catch (err) { /* 忽略 */ }
      }, 300);
    });

    /* 全局扫码兜底（v3.0.7）：熄屏再点亮等场景下焦点恢复不可靠（实测 v3.0.6 的
     * 失焦自愈 + visibilitychange 聚焦仍会漏），扫码枪键入会散落在页面上。
     * 扫码枪是高速键入（键间隔 <30ms），人工打字做不到——在 document 级捕获
     * 「高速连续可打印字符 + 回车」特征序列，无论焦点在哪都组装出来按扫码处理。 */
    var scanBuf = '', scanLastT = 0;
    document.addEventListener('keydown', function (e) {
      if ($('app').hidden) return;                       /* 未登录不处理 */
      var t = e.target;
      var isScanBox = (t === $('scan') || (t && t.id === 'stkScan'));
      if (t && t !== document.body && /INPUT|TEXTAREA|SELECT/.test(t.tagName)) {
        /* v3.0.9：焦点在扫码框时原由 input 流处理；但 composing 悬挂会让 input
         * 被永久跳过（场景 F），此时必须由全局兜底接管，否则双重拦截。 */
        if (!isScanBox || !composing) return;
      }
      var now = Date.now();
      if (now - scanLastT > 200) scanBuf = '';           /* 键间隔过大：重新累计 */
      scanLastT = now;
      if (e.key === 'Enter') {
        if (scanBuf.length >= 4) {
          var code = scanBuf;
          scanBuf = '';
          if (state.type === 'stocktake') {
            var sf = $('stkScan');
            if (sf) { sf.value = code; stkScanCode(); }   /* 盘点模式：定位到明细行 */
          } else {
            $('scan').value = code;                      /* 回填扫码框，界面可见可追溯 */
            clearTimeout(searchTimer);
            search();
          }
          e.preventDefault();
        } else {
          scanBuf = '';
        }
        return;
      }
      if (e.key && e.key.length === 1) scanBuf += e.key; /* 只累计可打印字符 */
    });

    /* 周期焦点保活：亮屏/解锁后浏览器焦点时序不可靠（visibilitychange 单次 focus
     * 可能被系统夺回），每 2.5s 巡检一次——焦点不在任何输入控件时拉回扫码框。 */
    setInterval(function () {
      if (document.visibilityState !== 'visible' || $('app').hidden) return;
      var ae = document.activeElement;
      if (ae && (ae === $('scan') || ae.id === 'operator' || ae.id === 'qty' ||
                 ae.id === 'remark' || ae.id === 'pin' || ae.id === 'stkScan' || ae.id === 'stkOp' ||
                 (ae.className && String(ae.className).indexOf('sl-qty') >= 0))) return;
      /* 盘点模式不抢焦点到已隐藏的出库扫码框，由盘点页自己的输入框接管 */
      if (state.type === 'stocktake') return;
      try { $('scan').focus(); } catch (err) { /* 忽略 */ }
    }, 2500);

    Array.prototype.forEach.call(document.querySelectorAll('.tab'), function (b) {
      b.onclick = function () { setType(b.getAttribute('data-type')); };
    });

    /* 盘点：建单 / 续盘 / 扫码定位 / 提交 */
    if ($('stkStart')) $('stkStart').onclick = startStocktake;
    if ($('stkSubmit')) $('stkSubmit').onclick = submitStocktake;
    if ($('stkBack')) $('stkBack').onclick = function () {
      state.stkDoc = null;
      state.stkDocId = 0;
      saveSession();
      $('stkRun').hidden = true;
      $('stkSetup').hidden = false;
      loadStocktakeList();
      $('stkOp').focus();
    };
    if ($('stkScan')) {
      $('stkScan').addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); stkScanCode(); }
      });
    }

    $('operator').addEventListener('keydown', function (e) {
      if (e.key === 'Enter') { e.preventDefault(); submit(); }
    });
    /* 焦点离开时把工号换成姓名（扫工牌/手输工号都能落到人名上） */
    $('operator').addEventListener('blur', resolveOpField);
    $('operator').addEventListener('change', resolveOpField);

    $('qtyMinus').onclick = function () {
      var v = parseFloat($('qty').value) || 0;
      $('qty').value = String(Math.max(1, v - 1));
    };
    $('qtyPlus').onclick = function () {
      var v = parseFloat($('qty').value) || 0;
      $('qty').value = String(v + 1);
    };

    $('submit').onclick = submit;

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && !$('app').hidden) {
        ping();
        restoreOnVisible();
        /* 从后台回到前台时把当前模式的扫码框拉回焦点，避免第一次扫码没反应 */
        setTimeout(function () {
          var el = state.type === 'stocktake'
            ? (state.stkDoc ? $('stkScan') : $('stkOp'))
            : $('scan');
          if (el) { try { el.focus(); } catch (err) { /* 忽略 */ } }
        }, 200);
      }
    });
    /* bfcache 恢复 / WebView 进程回收后重载：pageshow 是 visibilitychange 之外
     * 唯一可靠的「页面又活了」信号。两条事件可能同帧到达，restoreOnVisible 内去重。 */
    window.addEventListener('pageshow', function () {
      if (!$('app').hidden) restoreOnVisible();
    });
  }

  /* ---------------- 启动 ---------------- */
  function start() {
    bind();
    state.token = localStorage.getItem(TOKEN_KEY) || '';
    restoreSession();                              /* v3.0.9：进程回收重载后恢复内存态 */
    ping().then(function (j) {
      if (!j || !j.ok) { showLogin(''); return; }
      if (!state.token) { showLogin(''); return; }
      // 用轻量接口验证令牌是否仍有效
      return api('/api/operators').then(function (r) {
        if (r._status === 401) { showLogin('登录已失效，请重新输入 PIN'); return; }
        hideLogin();
        boot();
        restoreOnVisible(true);                    /* 恢复扫码卡片 / 多结果列表 / 盘点单 */
      });
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
