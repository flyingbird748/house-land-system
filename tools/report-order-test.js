'use strict';
/**
 * 自检：分析报告参数汇总里的单位顺序，跟随「单位管理」里的顺序调整
 *
 * 用法：BASE=http://127.0.0.1:9018 node tools/report-order-test.js
 *      CRED_FILE=<json> 指定系统管理员账号（缺省 %TEMP%/bk-cred.json）
 *
 * 口径：与 web/src/08-admin.js 的 walk() 一致 —— 父单位在前、下级紧跟，同级按 sort 升序。
 * 覆盖：初始树形顺序、顶级上移 / 下移后同步、台账未登记单位排在最后。全程自建数据并清理。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const BASE = process.env.BASE || 'http://127.0.0.1:8789';
let CRED = { username: 'admin', passwords: [] };
try {
  const f = process.env.CRED_FILE || path.join(os.tmpdir(), 'bk-cred.json');
  if (fs.existsSync(f)) CRED = Object.assign(CRED, JSON.parse(fs.readFileSync(f, 'utf8')));
} catch (e) { /* 用环境变量兜底 */ }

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
  console.log(`报告参数单位顺序自检 —— ${BASE}`);
  const T = await loginAs(CRED.username, CRED.passwords);
  if (!T) { console.log('无法登录系统管理员，终止'); process.exit(1); }
  const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + T };
  const gj = async (p) => (await fetch(BASE + p, { headers: H })).json();
  const pj = async (p, b) => (await fetch(BASE + p, { method: 'POST', headers: H, body: JSON.stringify(b) })).json();
  const del = async (p) => (await fetch(BASE + p, { method: 'DELETE', headers: H })).json();

  /** 复刻单位管理页的树形显示顺序（08-admin.js 的 walk） */
  const adminOrder = (rows) => {
    const cmp = (a, b) => (Number(a.sort || 0) - Number(b.sort || 0))
      || String(a.name).localeCompare(String(b.name), 'zh-CN');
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
    return { names: (r.rows || []).filter((x) => !x.virtual).map((x) => x.name), all: r.rows || [] };
  };

  const tag = Date.now().toString(36);
  const names = [`报告序甲-${tag}`, `报告序乙-${tag}`, `报告序丙-${tag}`];
  const child = `报告序甲子-${tag}`;
  const virtual = `台账未登记-${tag}`;
  const ids = [];
  let assetId = '';

  try {
    section('准备：三个顶级单位 + 一个下级单位');
    for (const n of names) ids.push((await pj('/api/units', { name: n })).unit.id);
    const a = await pj('/api/units', { name: child, parent: ids[0] });
    ids.unshift(a.unit.id); // 清理时先删子单位
    const units = (await gj('/api/units')).rows || [];
    const created = units.filter((u) => [...names, child].includes(u.name));
    check('单位创建齐备', created.length === 4, created.length);

    section('一、初始顺序：报告参数 = 单位管理树形顺序');
    const expect0 = adminOrder(created);
    const rep0 = await reportOrder();
    const got0 = rep0.names.filter((n) => [...names, child].includes(n));
    check('单位管理顺序为树形（父在前、子紧跟）', expect0[0] === names[0] && expect0[1] === child, expect0);
    check('报告参数初始顺序一致', JSON.stringify(got0) === JSON.stringify(expect0), { expect0, got0 });

    section('二、调整单位顺序后，报告参数同步变化');
    await pj('/api/units/sort', { id: ids[3], dir: 'top' }); // 丙移到顶级第一
    const units1 = (await gj('/api/units')).rows || [];
    const expect1 = adminOrder(units1.filter((u) => [...names, child].includes(u.name)));
    const got1 = (await reportOrder()).names.filter((n) => [...names, child].includes(n));
    check('丙上移到首位后，单位管理顺序变化', expect1[0] === names[2], expect1);
    check('报告参数同步为丙在前', JSON.stringify(got1) === JSON.stringify(expect1), { expect1, got1 });

    await pj('/api/units/sort', { id: ids[2], dir: 'up' }); // 乙上移
    const units2 = (await gj('/api/units')).rows || [];
    const expect2 = adminOrder(units2.filter((u) => [...names, child].includes(u.name)));
    const got2 = (await reportOrder()).names.filter((n) => [...names, child].includes(n));
    check('乙再次上移后，报告参数仍与单位管理一致', JSON.stringify(got2) === JSON.stringify(expect2), { expect2, got2 });
    check('子单位始终紧跟父单位', got2.indexOf(child) === got2.indexOf(names[0]) + 1, got2);

    section('三、台账未登记单位排在最后');
    const made = await pj('/api/assets', { name: '报告序测试资产', unit: virtual, assetNo: 'RO-' + tag, area: 10 });
    assetId = (made.asset || {}).id || '';
    const rep3 = await reportOrder();
    const virtualRows = rep3.all.filter((x) => x.virtual);
    check('台账未登记单位出现在汇总中', virtualRows.some((x) => x.name === virtual), virtualRows.map((x) => x.name));
    check('未登记单位排在所有登记单位之后',
      rep3.all.findIndex((x) => x.name === virtual) > rep3.all.reduce((last, x, i) => (x.virtual ? last : i), -1),
      rep3.all.map((x) => x.name));
  } catch (e) {
    fail++;
    console.log('  ✗ 执行异常：' + (e && e.stack || e));
  } finally {
    section('清理');
    try {
      if (assetId) await del('/api/assets/' + assetId);
      for (const id of ids) await del('/api/units/' + id);
      console.log('  临时数据已清理');
    } catch (e) { console.log('  清理异常：' + e.message); }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
