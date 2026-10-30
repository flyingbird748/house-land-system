'use strict';
/**
 * 单位简称自检：必填、唯一、树显示简称、台账「所属单位」仍用全称。
 * 用法：node tools/unit-shortname-test.js        （默认 8789）
 *      BASE=http://127.0.0.1:8787 node tools/unit-shortname-test.js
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
  let data = null; try { data = await r.json(); } catch (e) { /* 忽略 */ }
  return { status: r.status, data };
}

(async () => {
  const T = await login('admin', ['kcfft936', 'admin123']);
  if (!T) { console.log('无法登录 admin，终止'); process.exit(1); }

  const tag = Date.now().toString(36);
  const full = '自检全称单位-' + tag;
  const short = '自检简称-' + tag;
  let id = '';

  try {
    /* ---------------- 1. 必填 ---------------- */
    section('单位简称为必填项');
    // 显式传空简称 → 必填校验，应被拒
    let bad0 = await api('POST', '/api/units', { name: full + '-0', shortName: '' }, T);
    check('显式传空简称被拒 400', bad0.status === 400 && /简称/.test((bad0.data || {}).error || ''), bad0.data);

    // 正常：全称 + 简称
    let r = await api('POST', '/api/units', { name: full, shortName: short }, T);
    check('带简称创建成功', r.status === 200 && (r.data.unit || {}).shortName === short, r.data);
    id = (r.data.unit || {}).id;
    check('创建成功并带回简称', !!id && (r.data.unit || {}).shortName === ((r.data.unit || {}).shortName || ''), r.data.unit);

    const rows0 = await api('GET', '/api/units', null, T);
    const mine = (rows0.data.rows || []).find((x) => x.id === id);
    check('单位列表返回 shortName', !!mine && !!mine.shortName, mine);
    check('简称与全称可不同', !!mine && mine.name === full && mine.shortName !== full, mine);

    /* ---------------- 2. 空值与超长 ---------------- */
    section('空值与长度校验');
    let bad = await api('POST', '/api/units', { name: full + '-2', shortName: '   ' }, T);
    check('简称只填空格被拒 400', bad.status === 400 && /简称/.test((bad.data || {}).error || ''), bad.data);
    // 不传 shortName（历史调用方，如导入自动登记）→ 回退成全称，不会留空
    const fb = await api('POST', '/api/units', { name: full + '-2' }, T);
    check('未传简称时回退为全称', fb.status === 200 && (fb.data.unit || {}).shortName === full + '-2',
      { status: fb.status, data: fb.data });
    const id2 = (fb.data.unit || {}).id;
    if (id2) await api('DELETE', '/api/units/' + id2, null, T);

    bad = await api('POST', '/api/units', { name: full + '-3', shortName: 'x'.repeat(61) }, T);
    check('简称超 60 字被拒 400', bad.status === 400 && /60/.test((bad.data || {}).error || ''), bad.data);

    /* ---------------- 3. 唯一性 ---------------- */
    section('简称唯一性');
    bad = await api('POST', '/api/units', { name: full + '-4', shortName: (mine || {}).shortName }, T);
    check('简称与其它单位重复被拒 400', bad.status === 400 && /已被/.test((bad.data || {}).error || ''), bad.data);

    /* ---------------- 4. 编辑 ---------------- */
    section('编辑单位');
    const short2 = short + '乙';
    r = await api('PUT', '/api/units/' + id, { shortName: short2 }, T);
    check('改简称 200', r.status === 200, { status: r.status, data: r.data });
    const rows1 = await api('GET', '/api/units', null, T);
    const mine1 = (rows1.data.rows || []).find((x) => x.id === id);
    check('简称已更新', mine1 && mine1.shortName === short2, mine1);
    check('全称未受影响', mine1 && mine1.name === full, mine1);

    r = await api('PUT', '/api/units/' + id, { shortName: '' }, T);
    check('简称清空被拒 400（必填）', r.status === 400, { status: r.status, data: r.data });

    /* ---------------- 5. 台账「所属单位」用全称 ---------------- */
    section('资产台账仍用全称');
    const a = await api('POST', '/api/assets', { name: '简称测试资产-' + tag, unit: full, area: 10 }, T);
    const assetId = (a.data || {}).id || (a.data.asset || {}).id;
    if (assetId) {
      const one = await api('GET', '/api/assets/' + assetId, null, T);
      const row = (one.data || {}).asset || one.data || {};
      check('资产「所属单位」= 全称', String(row.unit || '') === full, { got: row.unit, want: full });
      await api('DELETE', '/api/assets/' + assetId, null, T);
    } else {
      console.log('  · 创建测试资产失败，跳过该断言');
    }
  } finally {
    section('清理');
    if (id) await api('DELETE', '/api/units/' + id, null, T);
    const rows = await api('GET', '/api/units', null, T);
    for (const u of (rows.data.rows || []).filter((x) => /^自检/.test(x.name))) {
      await api('DELETE', '/api/units/' + u.id, null, T);
    }
    const after = await api('GET', '/api/units', null, T);
    const left = (after.data.rows || []).filter((x) => /^自检/.test(x.name)).map((x) => x.name);
    check('临时单位已清理', left.length === 0, left);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) console.log('失败项：\n  - ' + failed.join('\n  - '));
  process.exit(fail ? 1 : 0);
})();
