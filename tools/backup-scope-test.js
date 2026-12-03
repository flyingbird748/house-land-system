'use strict';
/**
 * 自检：单位管理员「备份 / 恢复」的单位边界
 *
 * 用法：BASE=http://127.0.0.1:9018 node tools/backup-scope-test.js
 *      CRED_FILE=<json> 指定系统管理员账号（缺省 %TEMP%/bk-cred.json）
 *
 * 场景：A（本单位）/ A 的下级 / B（别的单位）+ 单位管理员（绑定 A）
 * 覆盖：备份范围、越权整包拒绝、伪造 id 冒用、预览拦截、合法备份的 merge / replace 恢复。
 * 全程自建临时单位 / 账号 / 资产，结束时清理；请在隔离库上运行。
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
const b64 = (obj) => Buffer.from(JSON.stringify(obj), 'utf8').toString('base64');
const clone = (obj) => JSON.parse(JSON.stringify(obj));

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
  console.log(`备份范围自检 —— ${BASE}`);
  const T = await loginAs(CRED.username, CRED.passwords);
  if (!T) { console.log('无法登录系统管理员，终止'); process.exit(1); }
  const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + T };

  const gj = async (p, h) => (await fetch(BASE + p, { headers: h || H })).json();
  const pj = async (p, b, h) => {
    const r = await fetch(BASE + p, { method: 'POST', headers: h || H, body: JSON.stringify(b) });
    return { status: r.status, body: await r.json() };
  };
  const del = async (p) => (await fetch(BASE + p, { method: 'DELETE', headers: H })).json();
  const backupJson = async (h, unit) => {
    const q = '/api/backup?format=json' + (unit ? '&unit=' + encodeURIComponent(unit) : '');
    const r = await fetch(BASE + q, { headers: h || H });
    return { status: r.status, body: await r.json() };
  };
  const preview = (content, h) => pj('/api/restore/preview', { content }, h);
  const restore = (content, mode, h) => pj('/api/restore', { content, mode }, h);

  const tag = Date.now().toString(36);
  const A = `备份自检A-${tag}`;
  const AC = `备份自检子-${tag}`;
  const B = `备份自检B-${tag}`;
  const UA = 'bsua' + tag;
  const UB = 'bsub' + tag;
  const PWD = 'BsTmp001';
  const ids = { units: [], users: [], assets: [] };

  try {
    section('准备：本单位 A / 下级 AC / 别的单位 B + 单位管理员');
    const uA = (await pj('/api/units', { name: A })).body.unit;
    const uAC = (await pj('/api/units', { name: AC, parent: uA.id })).body.unit;
    const uB = (await pj('/api/units', { name: B })).body.unit;
    ids.units.push(uB.id, uAC.id, uA.id);
    const ua = (await pj('/api/users', {
      username: UA, name: '备份自检单位管理员', role: 'unitadmin', unit: A, unitId: uA.id, password: PWD,
    })).body.user;
    const ub = (await pj('/api/users', {
      username: UB, name: '别的单位账号', role: 'unitadmin', unit: B, unitId: uB.id, password: PWD,
    })).body.user;
    ids.users.push(ub.id, ua.id);

    for (const [nm, no] of [[A, 'BS-A-1'], [AC, 'BS-AC-1'], [B, 'BS-B-1']]) {
      await pj('/api/assets', { name: '自检资产-' + nm, unit: nm, assetNo: no, area: 100 });
    }
    const allAssets = async () => (await gj('/api/assets?pageSize=all')).rows || [];
    const bRows = (await gj('/api/assets?unit=' + encodeURIComponent(B) + '&pageSize=all')).rows || [];
    const bAssetId = (bRows[0] || {}).id;
    const bBefore = JSON.stringify(bRows[0] || {});
    const allUsers = (await gj('/api/users')).rows || [];
    const adminUser = allUsers.find((u) => String(u.role) === 'admin') || {};
    const UT = await loginAs(UA, [PWD]);
    const UH = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + UT };
    check('测试数据齐备（A/下级/B 各有资产，单位管理员可登录）',
      !!uA.id && !!uAC.id && !!uB.id && !!bAssetId && !!UT);

    /* ------------------------------------------------------------------ */
    section('一、备份范围：只导出本单位及下级');
    const own = await backupJson(UH);
    check('单位管理员可导出备份', own.status === 200 && own.body.format === 'estate-backup', own.status);
    const oUnits = (own.body.data.units || []).map((u) => u.name);
    const oAssets = (own.body.data.assets || []).map((a) => a.unit);
    const oUsers = (own.body.data.users || []).map((u) => u.username);
    check('备份根单位是本单位', own.body.scope.unit === A, own.body.scope);
    check('单位含 A 与下级 AC、不含 B', oUnits.includes(A) && oUnits.includes(AC) && !oUnits.includes(B), oUnits);
    check('资产只属于 A / AC，不含 B', oAssets.length > 0 && oAssets.every((n) => n === A || n === AC), oAssets);
    check('用户不含别的单位账号与系统管理员', !oUsers.includes(UB) && !oUsers.includes(adminUser.username), oUsers);
    const badUnit = await backupJson(UH, B);
    check('指定别的单位备份被拒绝 403', badUnit.status === 403, badUnit.status);
    const child = await backupJson(UH, AC);
    check('可单独备份下级单位', child.status === 200 && (child.body.data.units || []).length === 1, child.status);
    const vis = await gj('/api/units', UH);
    check('单位下拉可见集合只含 A / AC',
      Array.isArray(vis.visible) && vis.visible.includes(A) && vis.visible.includes(AC) && !vis.visible.includes(B), vis.visible);

    /* ------------------------------------------------------------------ */
    section('二、含范围外数据的备份：整包拒绝');
    const full = await backupJson(H);
    check('系统管理员整库备份可取', full.status === 200 && (full.body.data.units || []).some((u) => u.name === B), full.status);
    const pvFull = await preview(b64(full.body), UH);
    check('预览即判定不可恢复', pvFull.status === 200 && pvFull.body.allowed === false, pvFull.body);
    check('预览给出明确原因', /范围|整包拒绝/.test(String(pvFull.body.reason || '')), pvFull.body.reason);
    const rsFull = await restore(b64(full.body), 'replace', UH);
    check('恢复整库备份被拒绝 403', rsFull.status === 403, rsFull.status);
    check('被拒后别的单位资产仍在且内容未变',
      JSON.stringify((await gj('/api/assets?unit=' + encodeURIComponent(B) + '&pageSize=all')).rows[0]) === bBefore);
    check('被拒后本单位 / 下级资产未被删除', (await allAssets()).filter((a) => a.unit === A || a.unit === AC).length === 2);

    const mk = (mutate) => { const p = clone(own.body); mutate(p); return b64(p); };
    const cases = [
      ['备份里夹带别的单位资产', (p) => p.data.assets.push({ id: 'fake-asset-1', unit: B, name: '越权资产', assetNo: 'X-1' })],
      ['伪造名称冒用别的单位资产 id', (p) => p.data.assets.push({ id: bAssetId, unit: A, name: '冒用', assetNo: 'X-2' })],
      ['伪造名称冒用别的单位单位 id', (p) => p.data.units.push({ id: uB.id, name: A })],
      ['夹带系统管理员账号（空单位）', (p) => p.data.users.push({ id: adminUser.id, username: adminUser.username, unit: '', role: 'admin', salt: 'x', hash: 'y' })],
      ['夹带别的单位账号', (p) => p.data.users.push({ id: ub.id, username: UB, unit: B, role: 'unitadmin', salt: 'x', hash: 'y' })],
      ['报告参数 key 指向别的单位', (p) => { p.data.reportParams[uB.id] = { a: 1 }; }],
      ['图片挂到别的单位资产', (p) => { p.data.images = [{ id: 'fake-img-1', assetId: bAssetId, file: 'x.png' }]; }],
    ];
    for (const [name, mutate] of cases) {
      const c = mk(mutate);
      const pv = await preview(c, UH);
      const rs = await restore(c, 'merge', UH);
      check(`${name}：预览拒绝 + 恢复 403`,
        pv.status === 200 && pv.body.allowed === false && rs.status === 403,
        { pv: pv.body.allowed, rs: rs.status });
    }
    check('全部伪造用例执行后，别的单位资产仍未被改动',
      JSON.stringify((await gj('/api/assets?unit=' + encodeURIComponent(B) + '&pageSize=all')).rows[0]) === bBefore);
    check('别的单位账号仍在', (await gj('/api/users')).rows.some((u) => u.username === UB));

    /* ------------------------------------------------------------------ */
    section('三、合法备份：正常恢复且不影响别的单位');
    const pvOwn = await preview(b64(own.body), UH);
    check('自己的备份预览通过', pvOwn.status === 200 && pvOwn.body.allowed === true, pvOwn.body);
    const rsMerge = await restore(b64(own.body), 'merge', UH);
    check('合并恢复成功', rsMerge.status === 200 && rsMerge.body.ok === true, rsMerge.body);
    check('合并后 A / 下级资产仍在', (await allAssets()).filter((a) => a.unit === A || a.unit === AC).length === 2);
    check('合并后别的单位资产未被删除或改写',
      JSON.stringify((await gj('/api/assets?unit=' + encodeURIComponent(B) + '&pageSize=all')).rows[0]) === bBefore);
    const rsReplace = await restore(b64(own.body), 'replace', UH);
    check('覆盖恢复成功', rsReplace.status === 200 && rsReplace.body.ok === true, rsReplace.body);
    check('覆盖后 A / 下级资产仍在', (await allAssets()).filter((a) => a.unit === A || a.unit === AC).length === 2);
    check('覆盖后别的单位资产仍在且内容未变',
      JSON.stringify((await gj('/api/assets?unit=' + encodeURIComponent(B) + '&pageSize=all')).rows[0]) === bBefore);
    check('覆盖后别的单位账号仍在', (await gj('/api/users')).rows.some((u) => u.username === UB));
    check('覆盖后系统管理员账号仍在', (await gj('/api/users')).rows.some((u) => String(u.role) === 'admin'));

  } catch (e) {
    fail++;
    console.log('  ✗ 执行异常：' + (e && e.stack || e));
  } finally {
    section('清理');
    try {
      const rows = (await gj('/api/assets?pageSize=all')).rows || [];
      for (const a of rows) {
        if ([A, AC, B].includes(String(a.unit || ''))) await del('/api/assets/' + a.id);
      }
      for (const id of ids.users) await del('/api/users/' + id);
      for (const id of ids.units) await del('/api/units/' + id);
      console.log('  临时数据已清理');
    } catch (e) { console.log('  清理异常：' + e.message); }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
