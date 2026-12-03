'use strict';
/**
 * 自检：单位管理「录入序号 → 保存设置 → 更新单位顺序」
 *
 * 用法：BASE=http://127.0.0.1:9027 node tools/unit-order-test.js
 *      CRED_FILE=<json> 指定系统管理员账号（缺省 admin/admin123）
 *
 * 口径：序号原样写入 units.sort，在「同一上级」内按数字升序；父在前、子紧跟。
 * 覆盖：权限（401/403）、8 类参数校验且失败不写入、保存后单位管理 / 报告参数
 *      汇总同步、序号持久化、跳号、重复序号兜底、原 ▲▼ 兼容。全程自建数据并清理。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const BASE = process.env.BASE || 'http://127.0.0.1:8789';
let CRED = { username: 'admin', passwords: ['admin123'] };
try {
  const f = process.env.CRED_FILE || path.join(os.tmpdir(), 'bk-cred.json');
  if (fs.existsSync(f)) CRED = Object.assign(CRED, JSON.parse(fs.readFileSync(f, 'utf8')));
} catch (e) { /* 用默认值兜底 */ }

let pass = 0; let fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra === undefined ? '' : ' → ' + JSON.stringify(extra)}`); }
};
const section = (t) => console.log(`\n[${t}]`);

async function loginAs(username, passwords) {
  for (const p of passwords || []) {
    const r = await fetch(BASE + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: p }),
    });
    const j = await r.json();
    if (j && j.token) return j.token;
  }
  return '';
}

(async () => {
  console.log(`单位序号设置自检 —— ${BASE}`);
  const T = await loginAs(CRED.username, CRED.passwords);
  if (!T) { console.log('无法登录系统管理员，终止'); process.exit(1); }
  const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + T };
  const req = async (method, p, body, headers) => {
    const r = await fetch(BASE + p, {
      method, headers: headers || H,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    let j = {};
    try { j = await r.json(); } catch (e) { /* 忽略空响应 */ }
    return { status: r.status, j };
  };
  const gj = (p) => req('GET', p);
  const pj = (p, b, h) => req('POST', p, b, h);
  const del = (p) => req('DELETE', p);

  /** 复刻单位管理页的树形显示顺序（08-admin.js 的 walk）与 reportcfg.unitOptions */
  const cmp = (a, b) => (Number(a.sort || 0) - Number(b.sort || 0))
    || String(a.name).localeCompare(String(b.name), 'zh-CN');
  const adminOrder = (rows) => {
    const out = [];
    const seen = new Set();
    const walk = (pid) => {
      rows.filter((u) => String(u.parent || '') === pid).sort(cmp).forEach((u) => {
        if (seen.has(u.id)) return;
        seen.add(u.id); out.push(u.name); walk(u.id);
      });
    };
    walk('');
    rows.slice().sort(cmp).forEach((u) => { if (!seen.has(u.id)) { seen.add(u.id); out.push(u.name); } });
    return out;
  };
  const reportOrder = async () => {
    const r = await gj('/api/settings/report');
    return (r.j.rows || []).filter((x) => !x.virtual).map((x) => x.name);
  };
  const unitRows = async () => (await gj('/api/units')).j.rows || [];
  const allOrders = (rows, override) => rows.map((u) => ({
    id: u.id,
    seq: override && Object.prototype.hasOwnProperty.call(override, u.id)
      ? override[u.id] : Number(u.sort || 0),
  }));

  const tag = Date.now().toString(36);
  const N = {
    A: `序号甲-${tag}`, B: `序号乙-${tag}`, C: `序号丙-${tag}`,
    A1: `序号甲子-${tag}`, A2: `序号甲丑-${tag}`,
  };
  const five = Object.values(N);
  const ids = [];

  try {
    section('准备：3 个顶级单位 + 2 个下级单位');
    for (const k of ['A', 'B', 'C']) {
      const r = await pj('/api/units', { name: N[k] });
      check(`创建 ${N[k]}`, r.status === 200 && !!(r.j.unit || {}).id, r.j);
      ids.push((r.j.unit || {}).id);
    }
    for (const k of ['A1', 'A2']) {
      const r = await pj('/api/units', { name: N[k], parent: ids[0] });
      check(`创建下级 ${N[k]}`, r.status === 200 && !!(r.j.unit || {}).id, r.j);
      ids.push((r.j.unit || {}).id);
    }
    let rows = await unitRows();
    let mine = rows.filter((u) => five.includes(u.name));
    check('单位创建齐备', mine.length === 5, mine.length);
    check('初始顺序为树形（父在前、子紧跟）',
      JSON.stringify(adminOrder(mine)) === JSON.stringify([N.A, N.A1, N.A2, N.B, N.C]),
      adminOrder(mine));

    section('一、权限：仅系统管理员可保存序号');
    const anon = await pj('/api/units/order', { orders: [] }, { 'Content-Type': 'application/json' });
    check('未登录 401', anon.status === 401, anon.status);
    const TU = await loginAs('unitadmin', ['unitadmin123']);
    if (TU) {
      const r = await pj('/api/units/order', { orders: allOrders(rows) },
        { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TU });
      check('单位管理员 403', r.status === 403, r.status);
    } else {
      check('单位管理员 403（默认账号可用）', false, 'unitadmin 无法登录，跳过');
    }

    section('二、参数校验：非法序号整包拒绝，且不写入任何数据');
    const before = JSON.stringify(adminOrder(mine));
    const badCases = [
      ['空列表', { orders: [] }, 400],
      ['非数组', { orders: 'x' }, 400],
      ['缺少 orders', {}, 400],
      ['序号非数字', { orders: allOrders(rows).map((o, i) => i === 0 ? Object.assign({}, o, { seq: 'abc' }) : o) }, 400],
      ['序号为空串', { orders: allOrders(rows).map((o, i) => i === 0 ? Object.assign({}, o, { seq: '' }) : o) }, 400],
      ['序号为小数', { orders: allOrders(rows).map((o, i) => i === 0 ? Object.assign({}, o, { seq: 1.5 }) : o) }, 400],
      ['序号为负数', { orders: allOrders(rows).map((o, i) => i === 0 ? Object.assign({}, o, { seq: -1 }) : o) }, 400],
      ['序号超上限', { orders: allOrders(rows).map((o, i) => i === 0 ? Object.assign({}, o, { seq: 1000000 }) : o) }, 400],
      ['重复单位 id', { orders: allOrders(rows).concat([allOrders(rows)[0]]) }, 400],
      ['不存在的单位 id', { orders: allOrders(rows).concat([{ id: 'unit_not_exist_' + tag, seq: 1 }]) }, 400],
      ['漏交单位', { orders: allOrders(rows).slice(1) }, 400],
    ];
    for (const [name, body, want] of badCases) {
      const r = await pj('/api/units/order', body);
      check(`${name} → ${want}`, r.status === want, { status: r.status, j: r.j });
    }
    rows = await unitRows();
    mine = rows.filter((u) => five.includes(u.name));
    check('非法请求未改动任何单位顺序', JSON.stringify(adminOrder(mine)) === before, adminOrder(mine));

    section('三、保存序号：单位管理与报告参数同步重排');
    const byName = {};
    mine.forEach((u) => { byName[u.name] = u.id; });
    const target = {};
    target[byName[N.C]] = 10;
    target[byName[N.A]] = 20;
    target[byName[N.B]] = 30;
    target[byName[N.A2]] = 1;
    target[byName[N.A1]] = 2;
    const saved = await pj('/api/units/order', { orders: allOrders(rows, target) });
    check('保存成功 200', saved.status === 200, { status: saved.status, j: saved.j });
    check('返回 total = 全部单位数', saved.j.total === rows.length, { total: saved.j.total, rows: rows.length });
    check('返回 updated = 5', saved.j.updated === 5, saved.j.updated);

    rows = await unitRows();
    mine = rows.filter((u) => five.includes(u.name));
    const expect = [N.C, N.A, N.A2, N.A1, N.B];
    const gotAdmin = adminOrder(mine);
    check('单位管理顺序按新序号：丙 → 甲 → 甲丑 → 甲子 → 乙',
      JSON.stringify(gotAdmin) === JSON.stringify(expect), gotAdmin);
    const gotReport = (await reportOrder()).filter((n) => five.includes(n));
    check('报告参数汇总表顺序同步', JSON.stringify(gotReport) === JSON.stringify(expect), gotReport);
    check('序号原样持久化（跳号 10/20/30/1/2）',
      mine.find((u) => u.name === N.C).sort === 10 &&
      mine.find((u) => u.name === N.A).sort === 20 &&
      mine.find((u) => u.name === N.B).sort === 30 &&
      mine.find((u) => u.name === N.A2).sort === 1 &&
      mine.find((u) => u.name === N.A1).sort === 2,
      mine.map((u) => [u.name, u.sort]));
    const rows2 = await unitRows();
    check('再次读取顺序不变', JSON.stringify(adminOrder(rows2.filter((u) => five.includes(u.name)))) === JSON.stringify(expect));

    section('四、重复序号按名称兜底，父级 / 下级互不影响');
    const same = {};
    mine.forEach((u) => { same[u.id] = 7; });
    const r4 = await pj('/api/units/order', { orders: allOrders(rows2, same) });
    check('全设相同序号仍成功', r4.status === 200, r4.status);
    rows = await unitRows();
    mine = rows.filter((u) => five.includes(u.name));
    const expect4 = adminOrder(mine);
    check('同级按名称兜底且子单位仍紧跟父单位',
      expect4.indexOf(N.A1) > expect4.indexOf(N.A) && expect4.indexOf(N.A2) > expect4.indexOf(N.A), expect4);
    check('报告参数与单位管理仍一致',
      JSON.stringify((await reportOrder()).filter((n) => five.includes(n))) === JSON.stringify(expect4));

    section('五、原有 ▲▼ 上移/下移仍兼容');
    const r5 = await pj('/api/units/sort', { id: byName[N.B], dir: 'top' });
    check('▲ 置顶成功', r5.status === 200 && r5.j.moved === true, r5.j);
    rows = await unitRows();
    const expect5 = adminOrder(rows.filter((u) => five.includes(u.name)));
    check('乙已排到顶级第一位', expect5[0] === N.B, expect5);
    check('报告参数同步置顶结果',
      JSON.stringify((await reportOrder()).filter((n) => five.includes(n))) === JSON.stringify(expect5));

    section('六、保存空库/单单位不报错（幂等）');
    const r6 = await pj('/api/units/order', { orders: allOrders(rows) });
    check('原样重提交也能成功（updated 可为 0）', r6.status === 200 && r6.j.updated === 0, r6.j);
  } catch (e) {
    fail++;
    console.log('  ✗ 执行异常 →', e && e.stack || e);
  } finally {
    section('清理');
    for (const id of ids.slice().reverse()) {
      if (!id) continue;
      try { await del('/api/units/' + encodeURIComponent(id)); } catch (e) { /* 忽略 */ }
    }
    const left = (await unitRows()).filter((u) => five.includes(u.name));
    check('测试单位已清理', left.length === 0, left.map((u) => u.name));
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
