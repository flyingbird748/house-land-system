'use strict';
/**
 * 合计不重复计算 自检（隔离环境）：验证后端 summary 与前端 recalc 口径一致。
 * 用法：BASE=http://127.0.0.1:9020 ADMIN_PASS=admin123 node tools/report-total-fix-test.js
 */
const BASE = process.env.BASE || 'http://127.0.0.1:9020';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
let pass = 0, fail = 0;
const check = (n, c, e) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (e === undefined ? '' : ' → ' + JSON.stringify(e))); } };

async function call(method, p, body, token) {
  const r = await fetch(BASE + p, {
    method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = {}; try { j = await r.json(); } catch (e) { j = {}; }
  return { status: r.status, data: j };
}
const login = async (u, p) => (await call('POST', '/api/auth/login', { username: u, password: p })).data.token;

(async () => {
  const T = await login('admin', ADMIN_PASS);
  if (!T) { console.log('登录失败'); process.exit(1); }
  const root = (await call('POST', '/api/units', { name: '国家税务总局重庆市税务局', shortName: '市局' }, T)).data.unit;
  const a = (await call('POST', '/api/units', { name: 'A区税务局', shortName: 'A区', parent: root.id }, T)).data.unit;
  const b = (await call('POST', '/api/units', { name: 'B区税务局', shortName: 'B区', parent: root.id }, T)).data.unit;
  await call('PUT', '/api/settings/report', { unit: a.id, approvedStaff: 10, deptCount: 2 }, T);
  await call('PUT', '/api/settings/report', { unit: b.id, approvedStaff: 7, deptCount: 3 }, T);

  let r = await call('GET', '/api/settings/report', undefined, T);
  const rows = r.data.rows || [];
  const rootRow = rows.find((x) => x.key === root.id);
  console.log('\n== 后端 summary ==');
  check('顶级行 auto=true', rootRow && rootRow.auto === true);
  check('顶级行汇总=17', rootRow && rootRow.values.approvedStaff === 17);
  check('合计 approvedStaff=17（未重复）', r.data.totals.approvedStaff === 17, r.data.totals);
  check('合计 deptCount=5（未重复）', r.data.totals.deptCount === 5, r.data.totals);
  check('unitCount=2（排除顶级）', r.data.unitCount === 2, r.data.unitCount);
  check('setCount=2', r.data.setCount === 2, r.data.setCount);

  console.log('\n== 模拟前端 recalc（跳过 auto 行）==');
  let sum = 0, cnt = 0;
  rows.forEach((u) => {
    if (u.auto) return; // 与修复后 recalc 一致
    const v = (u.values || {}).approvedStaff;
    if (v !== '' && v != null) { sum += Number(v); cnt++; }
  });
  check('前端口径合计=17', sum === 17, sum);
  check('前端口径已填=2', cnt === 2, cnt);
  check('前后端口径一致', sum === r.data.totals.approvedStaff);

  console.log(`\nPASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
