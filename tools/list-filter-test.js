'use strict';
/**
 * 自检：资产台账「遗留问题 / 混合使用」筛选 + 下拉候选值按台账数据实时更新
 *
 * 用法：BASE=http://127.0.0.1:9029 node tools/list-filter-test.js
 *      CRED_FILE=<json> 指定系统管理员账号（缺省 admin/admin123）
 *
 * 覆盖：两个新筛选（单选/多选/组合/导出）、filter-options 只返回台账真实出现过的值、
 *      空值不进下拉、单位子树过滤、权限隔离、增删改后实时变化。全程自建数据并清理。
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
  console.log(`台账筛选自检 —— ${BASE}`);
  const T = await loginAs(CRED.username, CRED.passwords);
  if (!T) { console.log('无法登录系统管理员，终止'); process.exit(1); }
  const req = async (method, p, body, headers) => {
    const r = await fetch(BASE + p, {
      method, headers: headers || { 'Content-Type': 'application/json', Authorization: 'Bearer ' + T },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const ct = r.headers.get('content-type') || '';
    let j = {};
    if (ct.includes('json')) { try { j = await r.json(); } catch (e) { /* 忽略 */ } }
    return { status: r.status, j, ct, buf: ct.includes('json') ? null : Buffer.from(await r.arrayBuffer()) };
  };
  const gj = (p, h) => req('GET', p, undefined, h);
  const pj = (p, b, h) => req('POST', p, b, h);
  const del = (p) => req('DELETE', p);
  const assets = (p) => gj('/api/assets' + (p ? '?' + p : '')).then((r) => r.j);
  const fopts = (p) => gj('/api/assets/filter-options' + (p ? '?' + p : '')).then((r) => r.j);

  const tag = Date.now().toString(36);
  const U1 = `筛选甲-${tag}`; const U2 = `筛选乙-${tag}`;
  const unitIds = []; const assetIds = [];
  const mkAsset = async (name, unit, extra) => {
    const r = await pj('/api/assets', Object.assign({ name, unit, assetNo: name, area: 10 }, extra));
    if (r.j.asset) assetIds.push(r.j.asset.id);
    return r;
  };

  try {
    section('准备：2 个单位 + 4 条覆盖各种取值的资产');
    for (const n of [U1, U2]) {
      const r = await pj('/api/units', { name: n });
      check(`创建单位 ${n}`, r.status === 200 && !!(r.j.unit || {}).id, r.j);
      unitIds.push((r.j.unit || {}).id);
    }
    const A = [
      ['A1', U1, { category: '办公用房', useStatus: '自用', hasTitle: '有产权', historicalIssue: '是', mixedUse: '是' }],
      ['A2', U1, { category: '其他用房', useStatus: '出租', hasTitle: '无产权', historicalIssue: '否', mixedUse: '否' }],
      ['A3', U2, { category: '办公用房', useStatus: '闲置', hasTitle: '有产权', historicalIssue: '是', mixedUse: '否' }],
      ['A4', U2, { category: '住宅', useStatus: '自用', hasTitle: '', historicalIssue: '', mixedUse: '' }],
    ];
    for (const [n, u, e] of A) {
      const r = await mkAsset(`筛选资产${n}-${tag}`, u, e);
      check(`创建资产 ${n}`, r.status === 200 && !!(r.j.asset || {}).id, r.j);
    }
    const all = await assets('pageSize=all');
    check('资产创建齐备（4 条）', (all.rows || []).length === 4, (all.rows || []).length);

    section('一、新增「遗留问题」「混合使用」筛选');
    const namesOf = (r) => (r.rows || []).map((a) => a.name).sort();
    const ends = (suffix) => A.filter((x) => suffix.includes(x[0])).map((x) => `筛选资产${x[0]}-${tag}`).sort();
    const r1 = await assets('pageSize=all&historicalIssue=' + encodeURIComponent('是'));
    check('遗留问题=是 → A1、A3', JSON.stringify(namesOf(r1)) === JSON.stringify(ends(['A1', 'A3'])), namesOf(r1));
    const r2 = await assets('pageSize=all&historicalIssue=' + encodeURIComponent('否'));
    check('遗留问题=否 → A2', JSON.stringify(namesOf(r2)) === JSON.stringify(ends(['A2'])), namesOf(r2));
    const r3 = await assets('pageSize=all&mixedUse=' + encodeURIComponent('是'));
    check('混合使用=是 → A1', JSON.stringify(namesOf(r3)) === JSON.stringify(ends(['A1'])), namesOf(r3));
    const r4 = await assets('pageSize=all&mixedUse=' + encodeURIComponent('否'));
    check('混合使用=否 → A2、A3', JSON.stringify(namesOf(r4)) === JSON.stringify(ends(['A2', 'A3'])), namesOf(r4));
    const r5 = await assets('pageSize=all&historicalIssue=' + encodeURIComponent('是') + '&mixedUse=' + encodeURIComponent('否'));
    check('组合筛选 → A3', JSON.stringify(namesOf(r5)) === JSON.stringify(ends(['A3'])), namesOf(r5));
    const r6 = await assets('pageSize=all&category=' + encodeURIComponent('办公用房') + '&historicalIssue=' + encodeURIComponent('是'));
    check('与既有分类筛选叠加 → A1、A3', JSON.stringify(namesOf(r6)) === JSON.stringify(ends(['A1', 'A3'])), namesOf(r6));
    const r7 = await assets('pageSize=all&historicalIssue=' + encodeURIComponent('是,否'));
    check('多选 是,否 → A1、A2、A3', JSON.stringify(namesOf(r7)) === JSON.stringify(ends(['A1', 'A2', 'A3'])), namesOf(r7));
    const r8 = await assets('pageSize=all&mixedUse=' + encodeURIComponent('不存在的值'));
    check('筛未出现的值 → 0 条', (r8.rows || []).length === 0, namesOf(r8));

    section('二、下拉候选值：只含台账真实出现过的值');
    const o = await fopts();
    check('返回 6 组候选值', ['category', 'useStatus', 'hasTitle', 'historicalIssue', 'mixedUse', 'unit'].every((k) => Array.isArray(o[k])), Object.keys(o));
    check('遗留问题 = [是, 否] 且按业务顺序', JSON.stringify(o.historicalIssue) === JSON.stringify(['是', '否']), o.historicalIssue);
    check('混合使用 = [是, 否]', JSON.stringify(o.mixedUse) === JSON.stringify(['是', '否']), o.mixedUse);
    check('分类只含台账出现的 3 个值（不含车库/土地等固定枚举）',
      JSON.stringify(o.category.slice().sort()) === JSON.stringify(['住宅', '办公用房', '其他用房'].sort()), o.category);
    check('状态只含台账出现的 3 个值', JSON.stringify(o.useStatus.slice().sort()) === JSON.stringify(['自用', '出租', '闲置'].sort()), o.useStatus);
    check('产权只含台账出现的 2 个值', JSON.stringify(o.hasTitle.slice().sort()) === JSON.stringify(['有产权', '无产权'].sort()), o.hasTitle);
    check('单位只含台账出现的 2 个单位', JSON.stringify(o.unit.slice().sort()) === JSON.stringify([U1, U2].sort()), o.unit);
    check('空值不进下拉（A4 的空产权/遗留/混合已被排除）',
      !o.hasTitle.includes('') && !o.historicalIssue.includes('') && !o.unit.includes(''));
    check('未登录访问 401', (await gj('/api/assets/filter-options', { 'Content-Type': 'application/json' })).status === 401);

    section('三、实时更新：数据增删改后下拉跟着变');
    const NEW_CAT = '临时分类' + tag;
    const r9 = await mkAsset(`筛选资产A5-${tag}`, U1, {
      category: NEW_CAT, useStatus: '自用', hasTitle: '有产权', historicalIssue: '是', mixedUse: '是',
    });
    check('新增一条带自定义分类的资产', r9.status === 200, r9.j);
    const o2 = await fopts();
    check('新分类立即出现在下拉里', o2.category.includes(NEW_CAT), o2.category);
    check('计数变化不影响其它组', o2.historicalIssue.includes('是') && o2.mixedUse.includes('是'));
    // 编辑该资产改成另一个自定义分类：旧值消失、新值出现（验证不是登录时缓存）
    const a5 = (r9.j.asset || {}).id;
    const NEW_CAT2 = '改后分类' + tag;
    const upd = await req('PUT', '/api/assets/' + encodeURIComponent(a5), { category: NEW_CAT2 });
    check('编辑资产成功', upd.status === 200, upd.j);
    const oEdit = await fopts();
    check('编辑后旧分类从下拉消失', !oEdit.category.includes(NEW_CAT), oEdit.category);
    check('编辑后新分类出现在下拉里', oEdit.category.includes(NEW_CAT2), oEdit.category);
    if (a5) await del('/api/assets/' + encodeURIComponent(a5));
    assetIds.splice(assetIds.indexOf(a5), 1);
    const o3 = await fopts();
    check('删除后该值立即从下拉消失', !o3.category.includes(NEW_CAT2), o3.category);
    check('聚合结果稳定可重复', JSON.stringify(await fopts()) === JSON.stringify(o3));

    section('四、单位子树过滤与权限隔离');
    const ou = await fopts('unit=' + encodeURIComponent(U1));
    check('传 unit=U1 时候选单位只含 U1', JSON.stringify(ou.unit) === JSON.stringify([U1]), ou.unit);
    check('传 unit=U1 时分类只含 U1 的值', !ou.category.includes('住宅') && ou.category.includes('办公用房'), ou.category);
    const TU = await loginAs('unitadmin', ['unitadmin123']);
    if (TU) {
      const h = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + TU };
      const r = await gj('/api/assets/filter-options', h);
      check('单位管理员可访问接口', r.status === 200, r.status);
      const units = r.j.unit || [];
      check('单位管理员候选单位不超出全量范围', units.every((n) => [U1, U2].includes(n)), units);
      const mine = await gj('/api/options', h);
      const myUnit = ((mine.j || {}).me || {}).unit || '';
      if (myUnit) {
        check('单位管理员只看到本单位台账数据', units.every((n) => n === myUnit), { units, myUnit });
      } else {
        check('单位管理员可见范围已收窄', units.length <= 1, units);
      }
    } else {
      check('单位管理员账号可用', false, 'unitadmin 登录失败');
    }

    section('五、导出与既有接口兼容');
    const body = { format: 'xlsx', pageSize: 'all', historicalIssue: '是', mixedUse: '否' };
    const ex = await pj('/api/export', body);
    check('POST 全量导出 200', ex.status === 200, ex.status);
    check('导出为 xlsx（PK 头）', ex.buf && ex.buf.length > 100 && ex.buf[0] === 0x50 && ex.buf[1] === 0x4b,
      ex.buf && ex.buf.slice(0, 4).toString('hex'));
    const legacy = await assets('pageSize=all&category=' + encodeURIComponent('办公用房'));
    check('既有 category 筛选仍生效', (legacy.rows || []).length === 2, namesOf(legacy));
    check('/api/options 未受影响（表单仍拿到完整枚举）',
      (await gj('/api/options')).j.fields.some((f) => f.key === 'category' && f.options.includes('车库')));
  } catch (e) {
    fail++;
    console.log('  ✗ 执行异常 →', e && e.stack || e);
  } finally {
    section('清理');
    for (const id of assetIds.slice().reverse()) {
      if (id) { try { await del('/api/assets/' + encodeURIComponent(id)); } catch (e) { /* 忽略 */ } }
    }
    for (const id of unitIds.slice().reverse()) {
      if (id) { try { await del('/api/units/' + encodeURIComponent(id)); } catch (e) { /* 忽略 */ } }
    }
    const left = await assets('pageSize=all');
    check('测试资产已清理', (left.rows || []).length === 0, (left.rows || []).length);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
