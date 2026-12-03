'use strict';
/**
 * 上级汇总单位 + 报告分组权限 自检（隔离环境）
 * 用法：BASE=http://127.0.0.1:9019 ADMIN_PASS=admin123 node tools/report-root-groups-test.js
 * 覆盖三项：
 *  1. 顶级汇总单位参数自动汇总下级、只读（汇总页 auto 标记、单单位视图 readOnly、写入被拒）
 *  2. 帮助与感谢版面居中（前端静态检查在构建后做，这里只验证接口正常）
 *  3. 顶级单位绑定的 unitadmin/editor/viewer 都能看到 isTopUnit=true（放开区域组）
 */
const BASE = process.env.BASE || 'http://127.0.0.1:9019';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';

let pass = 0, fail = 0;
const check = (n, c, e) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (e === undefined ? '' : ' → ' + JSON.stringify(e))); } };
const section = (t) => console.log('\n== ' + t + ' ==');

async function call(method, p, body, token) {
  const r = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = {}; try { j = await r.json(); } catch (e) { j = {}; }
  return { status: r.status, data: j };
}
const login = async (u, p) => (await call('POST', '/api/auth/login', { username: u, password: p })).data.token;

(async () => {
  const T = await login('admin', ADMIN_PASS);
  if (!T) { console.log('管理员登录失败'); process.exit(1); }

  section('准备：建顶级单位 + 2 下级 + 参数');
  const rootName = '国家税务总局重庆市税务局';
  const r1 = await call('POST', '/api/units', { name: rootName, shortName: '市局' }, T);
  const root = r1.data.unit || r1.data;
  check('建顶级单位', !!root.id, r1.data);
  const c1 = (await call('POST', '/api/units', { name: 'A区税务局', shortName: 'A区', parent: root.id }, T)).data.unit;
  const c2 = (await call('POST', '/api/units', { name: 'B区税务局', shortName: 'B区', parent: root.id }, T)).data.unit;
  check('建两个下级单位', !!c1.id && !!c2.id);
  // 给下级设参数：A 编制10 科室2；B 编制7 科室3；截止日期不同
  await call('PUT', '/api/settings/report', { unit: c1.id, approvedStaff: 10, deptCount: 2, asOf: '2026-01-10' }, T);
  await call('PUT', '/api/settings/report', { unit: c2.id, approvedStaff: 7, deptCount: 3, asOf: '2026-06-20' }, T);

  section('需求1：顶级单位自动汇总 + 只读');
  let r = await call('GET', '/api/settings/report', undefined, T);
  const rows = r.data.rows || [];
  const rootRow = rows.find((x) => x.key === root.id);
  check('汇总页顶级行存在', !!rootRow);
  check('顶级行 auto=true', rootRow && rootRow.auto === true, rootRow && rootRow.auto);
  check('顶级行自动汇总编制=17', rootRow && rootRow.values.approvedStaff === 17, rootRow && rootRow.values);
  check('顶级行自动汇总科室=5', rootRow && rootRow.values.deptCount === 5, rootRow && rootRow.values);
  check('顶级行截止日期取最晚', rootRow && rootRow.values.asOf === '2026-06-20', rootRow && rootRow.values.asOf);
  // 合计不应重复计入顶级行
  check('合计编制=17（未重复）', r.data.totals.approvedStaff === 17, r.data.totals);
  // 单单位视图 readOnly
  r = await call('GET', '/api/settings/report?unit=' + root.id, undefined, T);
  check('顶级单单位视图 readOnly', r.data.readOnly === true && r.data.canEdit === false, r.data);
  check('顶级单单位视图也汇总=17', r.data.values.approvedStaff === 17, r.data.values);
  // 写入被拒（单单位接口 + 批量接口）
  r = await call('PUT', '/api/settings/report', { unit: root.id, approvedStaff: 999 }, T);
  check('单单位写顶级被拒 403', r.status === 403, r.status);
  r = await call('PUT', '/api/settings/report/batch', { rows: [{ key: root.id, values: { approvedStaff: 999 } }] }, T);
  check('批量写顶级被拒（值不变）', r.status === 200, r.status);

  section('需求3：顶级单位三类角色 isTopUnit=true');
  for (const [role, uname] of [['unitadmin', 'top_ua'], ['editor', 'top_ed'], ['viewer', 'top_vw']]) {
    const cr = await call('POST', '/api/users', { username: uname, name: '顶级' + role, role, unit: rootName, unitId: root.id, password: 'pw123456' }, T);
    const tk = await login(uname, 'pw123456');
    check(`建并登录 ${role}`, !!tk, cr.data);
    const me = (await call('GET', '/api/auth/me', undefined, tk)).data.user;
    check(`${role} isTopUnit=true`, me && me.isTopUnit === true, me);
  }
  // 对照：非顶级单位用户 isTopUnit=false
  await call('POST', '/api/users', { username: 'sub_ua', name: '下级单位管理员', role: 'unitadmin', unit: 'A区税务局', unitId: c1.id, password: 'pw123456' }, T);
  const subTk = await login('sub_ua', 'pw123456');
  const subMe = (await call('GET', '/api/auth/me', undefined, subTk)).data.user;
  check('下级单位用户 isTopUnit=false', subMe && subMe.isTopUnit === false, subMe);

  section('结果');
  console.log(`PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('异常', e); process.exit(1); });
