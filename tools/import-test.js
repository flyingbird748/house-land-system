'use strict';
/**
 * 自检：Excel 导入的单位权限与「跳过原因」提示
 * 用法：node tools/import-test.js                       （默认 http://127.0.0.1:8789）
 *      BASE=http://127.0.0.1:8787 node tools/import-test.js
 *      CRED_FILE=<json> ...                             # 缺省 %TEMP%/bk-cred.json
 *
 * 覆盖：新建单位后导入、下级单位只读、行内单位不可写时回落到导入页指定单位、
 *       仅新增模式与编号冲突、未登记单位提示、不同单位允许相同编号、
 *       跨单位同编号的「确认 / 放弃」闸门。全程自建临时单位/账号并清理。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { buildXlsx } = require(path.join(__dirname, '..', 'server', 'lib', 'xlsx-writer.js'));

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

const mkXlsx = (rows) => buildXlsx({ name: '台账', rows, colWidths: rows[0].map(() => 180) }).toString('base64');

(async () => {
  console.log(`导入自检 —— ${BASE}`);
  const T = await loginAs(CRED.username, CRED.passwords);
  if (!T) { console.log('无法登录，终止'); process.exit(1); }
  const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + T };
  const gj = async (p) => (await fetch(BASE + p, { headers: H })).json();
  const pj = async (p, b) => (await fetch(BASE + p, { method: 'POST', headers: H, body: JSON.stringify(b) })).json();
  const del = async (p) => (await fetch(BASE + p, { method: 'DELETE', headers: H })).json();

  const baseAssets = (await (await fetch(BASE + '/api/health')).json()).assets;
  const tag = Date.now().toString(36);
  const P = `导入自检父-${tag}`;
  const C = `导入自检子-${tag}`;
  const N = `导入自检新-${tag}`;
  const UA = `itua${tag}`;
  const PWD = 'ZjTmp001';
  const ids = { units: [], users: [], assets: [] };

  const imp = async (headers, rows, unit, mode, opts) => {
    const prev = await (await fetch(BASE + '/api/import/preview', {
      method: 'POST', headers, body: JSON.stringify({ content: mkXlsx(rows), fileName: 't.xlsx' }),
    })).json();
    const body = { token: prev.token, mode: mode || 'upsert', unit: unit || '' };
    // 默认视为用户已在「跨单位同编号」确认框点了确认；闸门本身单独测
    if (!opts || opts.confirmed !== false) body.confirmed = true;
    const cm = await (await fetch(BASE + '/api/import/commit', {
      method: 'POST', headers, body: JSON.stringify(body),
    })).json();
    return { prev, cm };
  };
  const rowsOf = (unitName, n, seq) => {
    const rows = [['资产名称', '所属单位', '资产编号', '产权面积']];
    for (let i = 1; i <= n; i++) rows.push([`资产${i}`, unitName, `IT-${seq}-${i}`, 100 + i]);
    return rows;
  };

  try {
    section('准备：新建单位与单位管理员');
    const pU = (await pj('/api/units', { name: P })).unit; ids.units.push(pU.id);
    const cU = (await pj('/api/units', { name: C, parent: pU.id })).unit; ids.units.push(cU.id);
    const uaUser = (await pj('/api/users', {
      username: UA, name: '导入自检单位管理员', role: 'unitadmin', unit: P, unitId: pU.id, password: PWD,
    })).user; ids.users.push(uaUser.id);
    const UT = await loginAs(UA, [PWD]);
    check('单位管理员可登录', !!UT);
    const UH = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + UT };

    section('下级单位只读：未指定目标单位时给出明确原因');
    {
      const { prev, cm } = await imp(UH, rowsOf(C, 5, tag + 'a'), '', 'upsert');
      check('预览标出不可写行数', prev.unitBlocked === 5, prev.unitBlocked);
      check('预览给出 error 级提示', (prev.issues || []).some((x) => x.level === 'error' && /可写范围|只读/.test(x.msg)));
      check('全部跳过（行为不变）', cm.created === 0 && cm.skipped === 5, cm);
      check('跳过原因写明下级单位只读', /下级单位（只读）/.test(String(((cm.skips || [])[0] || {}).reason)), (cm.skips || [])[0]);
      check('结果带原因汇总 notes', (cm.notes || []).some((n) => /跳过原因/.test(n)), cm.notes);
    }

    section('导入页指定目标单位：行内单位不可写时自动改导');
    {
      const { cm } = await imp(UH, rowsOf(C, 5, tag + 'b'), P, 'upsert');
      check('全部导入成功', cm.created === 5 && cm.skipped === 0, cm);
      check('回落计数正确', cm.unitFallback === 5, cm.unitFallback);
      const under = await gj('/api/assets?unit=' + encodeURIComponent(P) + '&pageSize=all');
      check('数据落在目标单位下', (under.rows || []).length === 5, (under.rows || []).length);
    }

    section('仅新增模式 + 编号已存在：说明原因');
    {
      const rows = [['资产名称', '所属单位', '资产编号', '产权面积'], ['重复项', P, `IT-${tag}b-1`, 111]];
      const { cm } = await imp(H, rows, '', 'insert');
      check('按预期跳过 1 条', cm.created === 0 && cm.skipped === 1, cm);
      check('原因写明编号已存在', /已存在/.test(String(((cm.skips || [])[0] || {}).reason)), (cm.skips || [])[0]);
    }

    section('系统管理员：Excel 单位未登记时给提示并正常导入');
    {
      const { prev, cm } = await imp(H, rowsOf(N, 3, tag + 'c'), '', 'upsert');
      check('未登记单位有 warn 提示', (prev.issues || []).some((x) => /尚未在/.test(x.msg)));
      check('导入成功', cm.created === 3 && cm.skipped === 0, cm);
      const nU = (await gj('/api/units')).rows.find((u) => u.name === N);
      if (nU) ids.units.push(nU.id);
    }

    section('不同单位允许相同资产编号：不跳过，按「单位+编号」更新本单位资产');
    {
      const NO = `IT-${tag}-same`;
      const hdr = ['资产名称', '所属单位', '资产编号', '产权面积'];
      const r1 = await imp(H, [hdr, ['甲单位资产', P, NO, 100]], '', 'upsert');
      check('P 单位首次导入为新增', r1.cm.created === 1 && r1.cm.skipped === 0, r1.cm);

      // 确认闸门：库里已有 P 的 NO，向 N 导入同编号时未确认应被拦下且不写库
      const gateRows = [hdr, ['乙单位资产', N, NO, 200]];
      const gatePrev = await (await fetch(BASE + '/api/import/preview', {
        method: 'POST', headers: H, body: JSON.stringify({ content: mkXlsx(gateRows), fileName: 't.xlsx' }),
      })).json();
      const gate = await (await fetch(BASE + '/api/import/commit', {
        method: 'POST', headers: H,
        body: JSON.stringify({ token: gatePrev.token, mode: 'upsert', unit: '' }),
      })).json();
      check('跨单位同编号触发确认闸门', gate.needConfirm === true, gate);
      check('提示含具体编号与所属单位', (gate.conflicts || []).some((x) => x.no === NO && x.unit === P), gate.conflicts);
      const beforeGate = (await gj('/api/assets?pageSize=all')).rows || [];
      check('未确认时不写入任何数据', beforeGate.filter((a) => a.unit === N && String(a.assetNo) === NO).length === 0, gate);

      const r2 = await imp(H, [hdr, ['乙单位资产', N, NO, 200]], '', 'upsert');
      check('别的单位已有同编号：不跳过，改为在本单位新增', r2.cm.created === 1 && r2.cm.skipped === 0, r2.cm);
      const r3 = await imp(H, [hdr, ['乙单位资产-改', N, NO, 300]], '', 'upsert', { confirmed: false });
      check('本单位同编号再次导入为更新', r3.cm.updated === 1 && r3.cm.created === 0, r3.cm);
      check('本单位已有同编号时不弹窗，直接更新', !r3.cm.needConfirm, r3.cm);
      const all = (await gj('/api/assets?pageSize=all')).rows || [];
      const same = all.filter((a) => String(a.assetNo) === NO);
      check('库中存在两条同编号资产', same.length === 2, same.map((a) => a.unit + '/' + a.assetNo));
      check('分别属于两个不同单位', new Set(same.map((a) => a.unit)).size === 2, same.map((a) => a.unit));
      check('P 单位那条未被改动', same.some((a) => a.unit === P && a.name === '甲单位资产'), same.map((a) => a.unit + ':' + a.name));
      const made = await pj('/api/assets', { name: '手工同编号', unit: C, assetNo: NO });
      check('手工新增也允许跨单位同编号', !!made.asset, made);
      const dup = await pj('/api/assets', { name: '本单位重复编号', unit: P, assetNo: NO });
      check('同一单位内编号仍唯一', !dup.asset, dup);
    }
  } finally {
    section('清理临时数据');
    // 未登记单位不会进单位表，只能按资产名/单位名扫一遍
    const all = await gj('/api/assets?pageSize=all');
    for (const a of (all.rows || [])) {
      if (/导入自检/.test(String(a.unit || '')) || /^IT-/.test(String(a.assetNo || ''))) await del('/api/assets/' + a.id);
    }
    const leftOver = (await gj('/api/assets?pageSize=all')).rows || [];
    const still = leftOver.filter((a) => /导入自检/.test(String(a.unit || '')) || /^IT-/.test(String(a.assetNo || '')));
    check('临时资产已清理', still.length === 0, still.map((x) => x.unit + '/' + x.assetNo));
    for (const id of ids.users) await del('/api/users/' + id);
    for (const id of ids.units.slice().reverse()) await del('/api/units/' + id);   // 先子后父
    const u2 = (await gj('/api/units')).rows || [];
    check('临时单位已清理', !u2.some((u) => String(u.name).indexOf('导入自检') === 0), u2.map((x) => x.name));
    const us2 = (await gj('/api/users')).rows || [];
    check('临时账号已清理', !us2.some((u) => String(u.username).indexOf('itua') === 0), us2.map((x) => x.username));
    const h = await (await fetch(BASE + '/api/health')).json();
    check('资产总数回到基线', h.assets === baseAssets, { now: h.assets, base: baseAssets });
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
