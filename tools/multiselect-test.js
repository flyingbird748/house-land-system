'use strict';
/**
 * 自检：台账 / 预览「同一字段复选」的后端查询口径
 *
 * 用法：BASE=http://127.0.0.1:9019 node tools/multiselect-test.js
 * 全程自建单位与资产并清理，须在隔离临时库上运行，不要指向真实库。
 */
const BASE = process.env.BASE || 'http://127.0.0.1:8789';
let pass = 0; let fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra === undefined ? '' : ' → ' + JSON.stringify(extra)}`); }
};
const section = (t) => console.log(`\n[${t}]`);

(async () => {
  console.log(`多选筛选自检 —— ${BASE}`);
  const lr = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  const lj = await lr.json();
  const T = lj && lj.token;
  if (!T) { console.log('无法登录系统管理员，终止', lj); process.exit(1); }
  const req = async (method, p, body) => {
    const r = await fetch(BASE + p, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + T },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const ct = r.headers.get('content-type') || '';
    let j = null; let text = '';
    if (ct.includes('json')) { try { j = await r.json(); } catch (e) { /* ignore */ } }
    else text = await r.text();
    return { status: r.status, j, text };
  };
  const get = (p) => req('GET', p);
  const post = (p, b) => req('POST', p, b);
  const del = (p) => req('DELETE', p);
  const names = (r) => ((r.j && r.j.rows) || []).map((a) => a.name).sort();

  const tag = Date.now().toString(36);
  const U1 = `多选甲-${tag}`, U2 = `多选乙-${tag}`;
  const unitIds = [], assetIds = [];
  const mk = async (name, unit, extra) => {
    const r = await post('/api/assets', Object.assign({ name, unit, assetNo: name, area: 10 }, extra || {}));
    if (r.j && r.j.asset && r.j.asset.id) assetIds.push(r.j.asset.id);
    return r;
  };
  const A = [
    ['A-出租', U1, { useStatus: '出租', category: '办公用房', hasTitle: '有产权', historicalIssue: '是' }],
    ['A-出借', U1, { useStatus: '出借', category: '住宅', hasTitle: '无产权', historicalIssue: '否' }],
    ['A-自用', U2, { useStatus: '自用', category: '办公用房', hasTitle: '有产权', historicalIssue: '是', lng: 106.55, lat: 29.56 }],
    ['A-闲置', U2, { useStatus: '闲置', category: '其他用房', hasTitle: '', historicalIssue: '' }],
  ];

  try {
    section('准备：2 个单位 + 4 条资产（1 条已标注）');
    for (const n of [U1, U2]) {
      const r = await post('/api/units', { name: n });
      check(`创建单位 ${n}`, r.status === 200 && !!((r.j || {}).unit || {}).id, r.j);
      if (r.j && r.j.unit) unitIds.push(r.j.unit.id);
    }
    for (const [n, u, e] of A) {
      const r = await mk(`${n}-${tag}`, u, e);
      check(`创建资产 ${n}`, r.status === 200 && !!((r.j || {}).asset || {}).id, r.j);
    }
    const expect = (suffixes) => suffixes.map((s) => `${s}-${tag}`).sort();

    section('一、同一字段复选（逗号分隔走 IN 查询）');
    let r = await get('/api/assets?pageSize=all&useStatus=' + encodeURIComponent('出租,出借'));
    check('使用状态 出租,出借 → 2 条', JSON.stringify(names(r)) === JSON.stringify(expect(['A-出租', 'A-出借'])), names(r));
    r = await get('/api/assets?pageSize=all&category=' + encodeURIComponent('办公用房,住宅'));
    check('分类 办公用房,住宅 → 3 条', JSON.stringify(names(r)) === JSON.stringify(expect(['A-出租', 'A-出借', 'A-自用'])), names(r));
    r = await get('/api/assets?pageSize=all&historicalIssue=' + encodeURIComponent('是,否'));
    check('遗留问题 是,否 → 3 条', names(r).length === 3, names(r));
    r = await get('/api/assets?pageSize=all&hasTitle=' + encodeURIComponent('有产权,无产权'));
    check('产权 有产权,无产权 → 3 条', names(r).length === 3, names(r));
    r = await get('/api/assets?pageSize=all&unit=' + encodeURIComponent(U1 + ',' + U2));
    check('单位多选 → 4 条', names(r).length === 4, names(r));
    r = await get('/api/assets?pageSize=all&useStatus=' + encodeURIComponent('出租,出借') + '&category=' + encodeURIComponent('住宅'));
    check('跨字段叠加（出租或出借 且 住宅）→ 1 条', JSON.stringify(names(r)) === JSON.stringify(expect(['A-出借'])), names(r));

    section('二、地图标注多选');
    r = await get('/api/assets?pageSize=all&marked=yes');
    check('已标注 → 1 条', JSON.stringify(names(r)) === JSON.stringify(expect(['A-自用'])), names(r));
    r = await get('/api/assets?pageSize=all&marked=no');
    check('未标注 → 3 条', JSON.stringify(names(r)) === JSON.stringify(expect(['A-出租', 'A-出借', 'A-闲置'])), names(r));
    r = await get('/api/assets?pageSize=all&marked=' + encodeURIComponent('yes,no'));
    check('已标注,未标注 → 4 条', names(r).length === 4, names(r));
    r = await get('/api/assets?pageSize=all&marked=' + encodeURIComponent('no') + '&useStatus=' + encodeURIComponent('出租,出借'));
    check('标注与状态多选叠加 → 2 条', names(r).length === 2, names(r));

    section('三、下拉候选值与导出');
    const fo = await get('/api/assets/filter-options?unit=' + encodeURIComponent(U1 + ',' + U2));
    check('filter-options 支持多选单位', fo.status === 200 && (fo.j.useStatus || []).includes('出借'), fo.j && fo.j.useStatus);
    const ex = await post('/api/export', { format: 'csv', pageSize: 'all', useStatus: ['出租', '出借'], marked: ['yes', 'no'] });
    const lines = (ex.text || '').split(/\r?\n/).filter(Boolean);
    check('导出数组参数 → 表头 + 2 条', ex.status === 200 && lines.length === 3, { status: ex.status, lines: lines.length });
    const ex2 = await post('/api/export', { format: 'csv', pageSize: 'all', marked: ['yes'] });
    const lines2 = (ex2.text || '').split(/\r?\n/).filter(Boolean);
    check('导出仅已标注 → 表头 + 1 条', ex2.status === 200 && lines2.length === 2, { status: ex2.status, lines: lines2.length });
  } catch (e) {
    fail++;
    console.log('  ✗ 执行异常 →', (e && e.stack) || e);
  } finally {
    section('清理');
    for (const id of assetIds.slice().reverse()) { try { await del('/api/assets/' + encodeURIComponent(id)); } catch (e) { /* ignore */ } }
    for (const id of unitIds.slice().reverse()) { try { await del('/api/units/' + encodeURIComponent(id)); } catch (e) { /* ignore */ } }
    const left = await get('/api/assets?pageSize=all');
    check('测试资产已清理', names(left).length === 0, names(left));
  }
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
