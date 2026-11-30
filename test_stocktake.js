'use strict';
/* ============================================================
 * test_stocktake.js — 盘点单数据层测试（纯 Node，无需 Electron）
 * 覆盖：建单快照冻结 / 单号递增 / 逐行录入 / 原子提交校正库存 /
 *       check 流水追溯 / 未盘行 / 作废 / 重复提交拦截 / 落盘。
 * 运行：node test_stocktake.js
 * ============================================================ */
const store = require('./store');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
const fails = [];
function ok(name, cond, extra) {
  if (cond) { pass++; return; }
  fail++; fails.push(name + (extra ? ' → ' + extra : ''));
  console.log('  ✗ ' + name + (extra ? ' → ' + extra : ''));
}
function eq(name, actual, expected) {
  ok(name, actual === expected, 'actual=' + JSON.stringify(actual) + ' expected=' + JSON.stringify(expected));
}
function expectThrow(name, fn, keyword) {
  try { fn(); ok(name, false, '未抛错'); }
  catch (e) { ok(name, String(e.message || '').indexOf(keyword) >= 0, e.message); }
}

(async function () {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spms-stocktake-test-'));
  store.setDataDir(tmp);
  store.open();

  const a = store.addPart({ code: '1001', name: '轴承', spec: '6204', location: 'A1-01', unit: '个', stock: 10, safeStock: 5 });
  const b = store.addPart({ code: '1002', name: '螺栓', spec: 'M8', location: 'A1-01', unit: '个', stock: 2, safeStock: 1 });
  const c = store.addPart({ code: '1003', name: '垫片', spec: 'Φ10', location: 'B2-01', unit: '片', stock: 7, safeStock: 2 });

  /* ---- 建单：按库位精确匹配 + 快照冻结 ---- */
  const doc = store.createStocktake('A1-01', '张三', '月度盘点');
  eq('盘点单号格式', /^PD-\d{8}-001$/.test(doc.no), true);
  eq('按库位命中 2 项', doc.lines.length, 2);
  eq('盘点人写入', doc.operator, '张三');
  eq('备注写入', doc.note, '月度盘点');
  eq('初始状态进行中', doc.status, 'doing');
  eq('快照库存 1001', doc.lines[0].systemStock, 10);
  eq('快照库存 1002', doc.lines[1].systemStock, 2);
  eq('快照不含其它库位', doc.lines.some((l) => l.code === '1003'), false);

  /* 建单后发生出入库，快照不动 */
  store.addTransaction({ type: 'out', partId: a, quantity: 3, operator: '李四', time: Date.now() });
  eq('出库后实时库存变 7', store.get('parts', a).stock, 7);
  eq('快照仍冻结为 10', store.getStocktake(doc.id).lines[0].systemStock, 10);

  /* ---- 逐行录入：只改单据，不碰 parts.stock ---- */
  store.saveStocktakeActual(doc.id, a, 9, '张三');
  let d1 = store.getStocktake(doc.id);
  eq('实盘数落单', d1.lines[0].actual, 9);
  eq('差异自动算', d1.lines[0].diff, -1);
  eq('录入不校正库存', store.get('parts', a).stock, 7);
  eq('录入不写流水', store.getAll('transactions').length, 1);
  expectThrow('负数实盘被拒', () => store.saveStocktakeActual(doc.id, a, -1), '非负');
  expectThrow('非数字实盘被拒', () => store.saveStocktakeActual(doc.id, a, 'abc'), '非负');
  expectThrow('不在单内备品被拒', () => store.saveStocktakeActual(doc.id, c, 5), '不在本盘点单内');
  expectThrow('不存在的盘点单被拒', () => store.saveStocktakeActual(99999, a, 9), '不存在');

  /* 第二项未录入 → 提交时应列入 missing */
  const r = store.submitStocktake(doc.id, '张三', '李四');
  eq('提交成功', r.ok, true);
  eq('单据归档', store.getStocktake(doc.id).status, 'done');
  eq('提交后校正 1001 库存为 9', store.get('parts', a).stock, 9);
  eq('未盘 1002 库存保持不变', store.get('parts', b).stock, 2);
  eq('未盘行计入 missing', r.summary.missing.join(','), '1002');
  eq('已盘行数', r.summary.counted, 1);
  eq('盘亏汇总', r.summary.minus, 1);
  const checks = store.getAll('transactions').filter((t) => t.type === 'check');
  eq('差异行写一条 check 流水', checks.length, 1);
  eq('流水数量=差异值', checks[0].quantity, -1);
  eq('流水带盘点单号', checks[0].stocktakeNo, doc.no);
  eq('流水带盘点单 id', checks[0].stocktakeId, doc.id);
  eq('复核人留痕', store.getStocktake(doc.id).reviewer, '李四');
  expectThrow('归档后不能重复提交', () => store.submitStocktake(doc.id, '张三'), '重复提交');
  expectThrow('归档后不能再录实盘', () => store.saveStocktakeActual(doc.id, b, 8), '已归档');

  /* ---- 第二张单：快照取校正后的库存，单号递增 ---- */
  const doc2 = store.createStocktake('A1-01', '王五');
  eq('同日单号递增', doc2.no, 'PD-' + doc.no.slice(3, 11) + '-002');
  eq('新快照取最新库存 1001', doc2.lines[0].systemStock, 9);
  store.saveStocktakeActual(doc2.id, a, 9);
  store.saveStocktakeActual(doc2.id, b, 5);
  const r2 = store.submitStocktake(doc2.id, '王五');
  eq('盘盈汇总', r2.summary.plus, 3);
  eq('盘盈后库存仍为实盘 9', store.get('parts', a).stock, 9);
  eq('无未盘行', r2.summary.missing.length, 0);
  eq('check 流水累计 2 条', store.getAll('transactions').filter((t) => t.type === 'check').length, 2);

  /* ---- 全库盘点 / 作废 ---- */
  const all = store.createStocktake('*', '赵六');
  eq('全部库位命中 3 项', all.lines.length, 3);
  eq('全库单库位字段为 *', all.location, '*');
  const voided = store.createStocktake('B2-01', '赵六');
  const vr = store.voidStocktake(voided.id, '赵六');
  eq('作废成功', vr.ok, true);
  eq('作废状态', store.getStocktake(voided.id).status, 'void');
  expectThrow('作废旧单不能提交', () => store.submitStocktake(voided.id), '不能重复提交');
  expectThrow('重复作废被拒', () => store.voidStocktake(voided.id), '只有进行中');
  expectThrow('空库位建单被拒', () => store.createStocktake('不存在库位', '张三'), '没有备品');

  /* ---- 落盘一致性 ---- */
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'spms-data.json'), 'utf8'));
  eq('盘点单已落盘', saved.stocktakes.length, 4);
  eq('流水已落盘', saved.transactions.filter((t) => t.type === 'check').length, 2);
  eq('库存已落盘', saved.parts.find((p) => p.code === '1002').stock, 5);
  eq('归档单含 summary', !!saved.stocktakes[0].summary, true);

  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  console.log('\n' + (fail === 0 ? '全部通过' : '存在失败') + '：通过 ' + pass + ' 项，失败 ' + fail + ' 项');
  if (fail) { console.log('失败项：\n - ' + fails.join('\n - ')); process.exit(1); }
})().catch((e) => {
  console.error('测试异常：', e);
  process.exit(1);
});
