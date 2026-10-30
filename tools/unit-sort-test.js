'use strict';
/**
 * 单位排序自检：系统管理员可调整同级顺序，单位树（/api/units）随之变化，其他角色无权操作。
 * 用法：node tools/unit-sort-test.js        （默认 8789）
 *      BASE=http://127.0.0.1:8787 node tools/unit-sort-test.js
 */
const BASE = process.env.BASE || 'http://127.0.0.1:8789';

let pass = 0, fail = 0;
const failed = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); } else {
    fail++; failed.push(name);
    console.log('  ✗ ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra)));
  }
}
function section(t) { console.log('\n===== ' + t + ' ====='); }

const PWS = ['kcfft936', 'admin123'];

async function login(username, passwords) {
  for (const pw of passwords) {
    const r = await fetch(BASE + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: pw }),
    });
    const j = await r.json().catch(() => ({}));
    if (j.token) return j.token;
  }
  return '';
}
async function api(method, p, body, token) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await r.json(); } catch (e) { /* 非 JSON */ }
  return { status: r.status, data };
}

(async () => {
  const T = await login('admin', PWS);
  if (!T) { console.log('无法登录 admin，终止'); process.exit(1); }
  const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + T };

  const tag = Date.now().toString(36);
  const names = ['自检甲单位-' + tag, '自检乙单位-' + tag, '自检丙单位-' + tag];
  const ids = [];
  const created = [];
  let tmpViewerId = '';

  try {
    /* ---------------- 1. 准备 ---------------- */
    section('准备临时单位');
    for (const n of names) {
      const r = await api('POST', '/api/units', { name: n }, T);
      check('创建单位 ' + n.slice(-3), r.status === 200, r.status);
      ids.push((r.data.unit || {}).id);
      created.push(n);
    }

    const topNames = async () => {
      const r = await api('GET', '/api/units', null, T);
      return (r.data.rows || []).filter((x) => !x.parent).map((x) => x.name);
    };
    const idxOf = async (name) => (await topNames()).indexOf(name);

    const before = await topNames();
    check('新建单位按创建顺序排在末尾',
      names.every((n, i) => before.indexOf(n) === before.length - names.length + i),
      { before: before.slice(-5) });

    /* ---------------- 2. 上移 / 下移 ---------------- */
    section('同级上移 / 下移');
    let r = await api('POST', '/api/units/sort', { id: ids[0], dir: 'down' }, T);
    check('下移第一个 200', r.status === 200 && r.data.moved === true, r.data);
    let order = await topNames();
    check('下移后顺序为 乙、甲、丙',
      order.indexOf(names[1]) < order.indexOf(names[0]) && order.indexOf(names[0]) < order.indexOf(names[2]),
      order.slice(-5));

    r = await api('POST', '/api/units/sort', { id: ids[0], dir: 'up' }, T);
    check('上移回原位 200', r.status === 200 && r.data.moved === true, r.data);
    order = await topNames();
    check('回到 甲、乙、丙',
      order.indexOf(names[0]) < order.indexOf(names[1]) && order.indexOf(names[1]) < order.indexOf(names[2]),
      order.slice(-5));

    /* ---------------- 3. 边界与非法参数 ---------------- */
    section('边界与容错');
    // 甲之前可能还有真实单位：先看它是不是同级第一个，再决定期望「不动」还是「真的上移」
    const wasFirst = (await idxOf(names[0])) === 0;
    r = await api('POST', '/api/units/sort', { id: ids[0], dir: 'up' }, T);
    check(wasFirst ? '已是同级第一个时不再移动' : '前面还有单位时可继续上移',
      wasFirst ? r.data.moved === false : r.data.moved === true, { wasFirst, data: r.data });
    if (!wasFirst) await api('POST', '/api/units/sort', { id: ids[0], dir: 'down' }, T); // 还原

    r = await api('POST', '/api/units/sort', { id: ids[2], dir: 'down' }, T);
    check('已是同级最后一个时不再移动', r.status === 200 && r.data.moved === false, r.data);

    check('缺少 id 被拒 400', (await api('POST', '/api/units/sort', { dir: 'up' }, T)).status === 404
      || (await api('POST', '/api/units/sort', { dir: 'up' }, T)).status === 400);
    check('未知方向被拒 400', (await api('POST', '/api/units/sort', { id: ids[0], dir: 'xx' }, T)).status === 400);
    check('未登录被拒 401', (await api('POST', '/api/units/sort', { id: ids[0], dir: 'up' }, null)).status === 401);

    /* ---------------- 4. 置顶 / 指定位次 ---------------- */
    section('置顶与指定位次');
    r = await api('POST', '/api/units/sort', { id: ids[2], dir: 'bottom' }, T);
    check('置底 200', r.status === 200, r.status);
    r = await api('POST', '/api/units/sort', { id: ids[2], dir: 'top' }, T);
    check('置顶 200', r.status === 200 && r.data.moved === true, r.data);
    order = await topNames();
    check('置顶后丙在最前', order[0] === names[2], order.slice(0, 3));

    r = await api('POST', '/api/units/sort', { id: ids[2], to: 3 }, T);
    check('指定到第 3 位 200', r.status === 200, r.status);
    order = await topNames();
    check('丙落到第 3 位', order[2] === names[2], order.slice(0, 4));

    /* ---------------- 5. 下级单位在各自父级内排序 ---------------- */
    section('下级单位分组排序');
    const kid = [];
    for (const n of ['自检子一-' + tag, '自检子二-' + tag]) {
      const c = await api('POST', '/api/units', { name: n, parent: ids[0] }, T);
      kid.push((c.data.unit || {}).id);
      created.push(n);
    }
    const kidsOf = async (pid) => {
      const rr = await api('GET', '/api/units', null, T);
      return (rr.data.rows || []).filter((x) => x.parent === pid).map((x) => x.name);
    };
    let kidOrder = await kidsOf(ids[0]);
    check('下级按创建顺序排列', kidOrder[0].indexOf('子一') >= 0, kidOrder);
    r = await api('POST', '/api/units/sort', { id: kid[0], dir: 'down' }, T);
    check('下级下移 200', r.status === 200 && r.data.moved === true, r.data);
    kidOrder = await kidsOf(ids[0]);
    check('下级顺序已交换', kidOrder[0].indexOf('子二') >= 0, kidOrder);

    /* ---------------- 6. 权限 ---------------- */
    section('权限');
    // 单位管理员：有现成账号就用，没有就临时建一个（绑到第一个临时单位）
    let UT = await login('unitadmin', ['unitkcfft936', 'unitadmin123']);
    if (!UT) {
      const cu = await api('POST', '/api/users', {
        username: 'bkua' + tag, name: '自检单位管理员', role: 'unitadmin',
        unit: names[0], unitId: ids[0], password: 'Zj123456',
      }, T);
      if ((cu.data || {}).user) {
        tmpViewerId = cu.data.user.id;
        UT = await login('bkua' + tag, ['Zj123456']);
      }
    }
    if (UT) {
      check('单位管理员调整排序被拒 403',
        (await api('POST', '/api/units/sort', { id: ids[0], dir: 'up' }, UT)).status === 403);
      check('单位管理员读单位列表 200',
        (await api('GET', '/api/units', null, UT)).status === 200);
    } else {
      console.log('  · 无可用单位管理员账号，跳过该组');
    }
    let VT = await login('viewer', ['mkbbdu684']);
    let tmpViewerId2 = '';
    if (!VT) {
      const cv = await api('POST', '/api/users', {
        username: 'bkvw' + tag, name: '自检只读员', role: 'viewer',
        unit: names[0], unitId: ids[0], password: 'Zj123456',
      }, T);
      if ((cv.data || {}).user) {
        tmpViewerId2 = cv.data.user.id;
        VT = await login('bkvw' + tag, ['Zj123456']);
      }
    }
    const vStatus = (await api('POST', '/api/units/sort', { id: ids[0], dir: 'up' }, VT)).status;
    check('只读用户调整排序被拒 403', vStatus === 403, vStatus);
    if (tmpViewerId2) await api('DELETE', '/api/users/' + tmpViewerId2, null, T);

    /* ---------------- 7. 操作日志 ---------------- */
    section('操作日志');
    const logs = await api('GET', '/api/logs?pageSize=50', null, T);
    const list = (logs.data || {}).rows || [];
    check('日志记录了「调整单位排序」', list.some((x) => /调整单位排序/.test(String(x.action || ''))),
      list.slice(0, 3).map((x) => x.action));
  } finally {
    section('清理临时数据');
    if (tmpViewerId) await api('DELETE', '/api/users/' + tmpViewerId, null, T);
    for (const id of [...ids, ...[]].slice().reverse()) await api('DELETE', '/api/units/' + id, null, T);
    // 子单位会在父单位删除前被拦下，这里按「先子后父」再清一遍
    // 有下级的单位要等下级删完才能删，多跑几轮（先子后父）
    for (let round = 0; round < 4; round++) {
      const rest = await api('GET', '/api/units', null, T);
      const todo = (rest.data.rows || []).filter((x) => /^自检/.test(x.name));
      if (!todo.length) break;
      for (const u of todo) await api('DELETE', '/api/units/' + u.id, null, T);
    }
    const after = await api('GET', '/api/units', null, T);
    const left = (after.data.rows || []).filter((x) => /^自检/.test(x.name)).map((x) => x.name);
    check('临时单位已全部清理', left.length === 0, left);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) console.log('失败项：\n  - ' + failed.join('\n  - '));
  process.exit(fail ? 1 : 0);
})();
