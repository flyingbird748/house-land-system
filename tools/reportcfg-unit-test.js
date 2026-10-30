'use strict';
/**
 * 报告参数「各单位维护 + 系统设置只读汇总」端到端自检
 *
 *   node tools/reportcfg-unit-test.js                    # 默认 8789
 *   BASE=http://127.0.0.1:8787 node tools/reportcfg-unit-test.js
 *
 * 覆盖：汇总视图（只读）→ 单位参数写入 → 合计相加 / 截止日期取最晚 → 报告按范围取数
 *      → 单位管理员只能维护本单位 → 清除后回落自动推算。
 * 测试只写 settings.reportUnits，结束后全部还原。
 */
const BASE = process.env.BASE || 'http://127.0.0.1:8789';

let pass = 0;
let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); } else {
    fail++;
    console.log('  ✗ ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : ''));
  }
}

async function api(method, path, body, token) {
  const headers = {};
  if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const r = await fetch(BASE + path, {
    method, headers,
    body: body === undefined || body === null ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await r.json(); } catch (e) { data = null; }
  return { status: r.status, data };
}

async function login(users, passwords) {
  for (const u of users) {
    for (const p of passwords) {
      const r = await api('POST', '/api/auth/login', { username: u, password: p });
      if (r.status === 200 && r.data && r.data.token) return { token: r.data.token, user: r.data.user, username: u, password: p };
    }
  }
  return null;
}

/** 从报告 values 里取某个令牌的取值 */
function valOf(rep, token) {
  const arr = (rep && rep.values) || [];
  const hit = arr.find((v) => v && (v.token === token || v.label === token));
  return hit ? String(hit.value) : '';
}

async function main() {
  console.log('目标：' + BASE);

  const A = await login(['admin'], ['admin123', 'admin123', 'admin']);
  if (!A) { console.error('管理员登录失败，跳过'); process.exit(1); }
  const T = A.token;
  console.log('管理员登录成功\n');

  // 基线：库里可能已有其他单位的参数，断言用「增量」而不是绝对值
  const base = ((await api('GET', '/api/settings/report', null, T)).data || {}).totals || {};
  const num = (v) => Number(v) || 0;

  const UA = 'v:自检甲单位';   // 台账单位（未登记），避免污染真实单位表
  const UB = 'v:自检乙单位';
  const NA = '自检甲单位';
  const NB = '自检乙单位';

  const reset = async () => {
    await api('PUT', '/api/settings/report', { unit: UA, reset: true }, T);
    await api('PUT', '/api/settings/report', { unit: UB, reset: true }, T);
  };

  let tmpUserId = '';   // 临时建的单位管理员账号，收尾删除
  let tmpUnitId = '';   // 临时建的单位（避免测试碰到真实单位的数据），收尾删除
  try {
    /* ---- 1. 汇总视图（只读） ---- */
    console.log('1) 系统设置：只读汇总');
    const s0 = await api('GET', '/api/settings/report', null, T);
    check('返回汇总视图', s0.status === 200 && s0.data.mode === 'summary', s0.status);
    check('含各单位明细与合计', Array.isArray(s0.data.rows) && !!s0.data.totals);
    check('汇总标记为不可编辑', s0.data.canEdit === false);
    check('不带单位保存被拒 400',
      (await api('PUT', '/api/settings/report', { actualStaff: 1 }, T)).status === 400);

    /* ---- 2. 单位参数写入 ---- */
    console.log('2) 各单位分别维护');
    const ua = await api('PUT', '/api/settings/report',
      { unit: UA, actualStaff: 100, approvedStaff: 90, deptCount: 6, asOf: '2026-08-31' }, T);
    check('甲单位写入成功', ua.status === 200 && ua.data.values.actualStaff === 100, ua.data);
    check('返回单位名', ua.data.unitName === NA, ua.data.unitName);
    const ub = await api('PUT', '/api/settings/report',
      { unit: UB, actualStaff: 50, approvedStaff: 70, officeCount: 3, asOf: '2026-09-30' }, T);
    check('乙单位写入成功', ub.status === 200 && ub.data.values.actualStaff === 50, ub.data);

    /* ---- 3. 汇总 = 各单位相加 ---- */
    console.log('3) 汇总为各单位之和');
    const s1 = await api('GET', '/api/settings/report', null, T);
    const t = s1.data.totals || {};
    check('编制人数 = 各单位之和（+160）', Number(t.approvedStaff) === num(base.approvedStaff) + 160,
      { now: t.approvedStaff, base: base.approvedStaff });
    check('现有干部职工 = 各单位之和（+150）', Number(t.actualStaff) === num(base.actualStaff) + 150,
      { now: t.actualStaff, base: base.actualStaff });
    check('仅一个单位填的项也计入',
      Number(t.deptCount) === num(base.deptCount) + 6 && Number(t.officeCount) === num(base.officeCount) + 3, t);
    check('截止日期取最晚 2026-09-30', String(t.asOf) === '2026-09-30', t.asOf);
    const rowA = (s1.data.rows || []).find((r) => r.key === UA);
    const rowB = (s1.data.rows || []).find((r) => r.key === UB);
    check('明细含甲单位且已填', rowA && rowA.hasOwn === true && rowA.values.actualStaff === 100, rowA);
    check('明细含乙单位且已填', rowB && rowB.hasOwn === true && rowB.values.actualStaff === 50, rowB);

    /* ---- 4. 报告按统计范围取数 ---- */
    console.log('4) 报告取数');
    const ra = await api('GET', '/api/report?unit=' + encodeURIComponent(NA), null, T);
    check('甲单位报告用本单位值 100', valOf(ra.data, '现有干部职工') === '100', valOf(ra.data, '现有干部职工'));
    check('标记 paramScope=unit', ra.data.meta && ra.data.meta.paramScope === 'unit', ra.data.meta);
    const rb = await api('GET', '/api/report?unit=' + encodeURIComponent(NB), null, T);
    check('乙单位报告用本单位值 50', valOf(rb.data, '现有干部职工') === '50', valOf(rb.data, '现有干部职工'));
    check('乙单位截止日期 2026年9月30日', /2026年9月30日/.test(valOf(rb.data, '截止日期')), valOf(rb.data, '截止日期'));
    const rn = await api('GET', '/api/report?unit=' + encodeURIComponent('不存在的单位XYZ'), null, T);
    check('无参数单位回落自动推算', rn.data.meta && rn.data.meta.paramScope === 'none', rn.data.meta);

    /* ---- 5. 单位管理员权限 ---- */
    console.log('5) 单位管理员只能维护本单位');
    let U = await login(['unitadmin'], ['unitadmin123', 'unitadmin123', 'admin123']);
    if (!U) {
      // 库里没有单位管理员账号时临时建「单位 + 单位管理员」（绝不挂到真实单位上，避免动到真实数据）
      const tu = await api('POST', '/api/units', { name: '自检临时单位-' + Date.now().toString(36) }, T);
      tmpUnitId = ((tu.data || {}).unit || {}).id || '';
      if (tmpUnitId) {
        const created = await api('POST', '/api/users', {
          username: '自检单位管理员', name: '自检单位管理员', role: 'unitadmin',
          unit: ((tu.data || {}).unit || {}).name || '', unitId: tmpUnitId, password: 'Zj123456',
        }, T);
        if (created.status === 200) {
          tmpUserId = (created.data.user || {}).id || '';
          U = await login(['自检单位管理员'], ['Zj123456']);
        }
      }
    }
    if (!U) {
      console.log('  · 该环境无法准备单位管理员账号，跳过该组');
    } else {
      const gu = await api('GET', '/api/settings/report', null, U.token);
      if (gu.status === 403 && /未绑定单位/.test(String((gu.data || {}).error || ''))) {
        // 空库环境：还没有任何单位，单位管理员自然绑不上单位 —— 属预期，跳过该组
        console.log('  · 该环境下单位管理员未绑定单位（尚未建立单位），跳过该组');
      } else {
      check('单位管理员读到本单位视图', gu.status === 200 && gu.data.mode === 'unit' && !!gu.data.unitName, gu.data);
      check('单位管理员可编辑', gu.data.canEdit === true);
      const mine = gu.data.unitKey;
      const mineBefore = Object.assign({}, gu.data.values);
      const putMine = await api('PUT', '/api/settings/report', { unit: mine, actualStaff: 12 }, U.token);
      check('维护本单位 200', putMine.status === 200 && putMine.data.values.actualStaff === 12, putMine.data);
      // 还原原值（该单位可能本来就有真实数据，不能直接清空）
      await api('PUT', '/api/settings/report', Object.assign({ unit: mine }, mineBefore), U.token);
      check('维护其他单位被拒 403',
        (await api('PUT', '/api/settings/report', { unit: UA, actualStaff: 5 }, U.token)).status === 403);
      }
    }

    /* ---- 6. 清除与回落 ---- */
    console.log('6) 清除单位参数');
    const rst = await api('PUT', '/api/settings/report', { unit: UA, reset: true }, T);
    check('清除成功', rst.status === 200 && rst.data.values.actualStaff === '', rst.data);
    const s2 = await api('GET', '/api/settings/report', null, T);
    check('合计回到基线 + 乙单位', Number(s2.data.totals.actualStaff) === num(base.actualStaff) + 50,
      { now: s2.data.totals.actualStaff, base: base.actualStaff });
    const ra2 = await api('GET', '/api/report?unit=' + encodeURIComponent(NA), null, T);
    check('清除后该单位报告回落自动推算', ra2.data.meta.paramScope === 'none', ra2.data.meta);

    /* ---- 7. 越权 ---- */
    console.log('7) 越权与未登录');
    check('未登录读汇总 401', (await api('GET', '/api/settings/report')).status === 401);
    check('未登录写参数 401', (await api('PUT', '/api/settings/report', { unit: UA, actualStaff: 1 })).status === 401);
  } finally {
    await reset();
    if (tmpUserId) await api('DELETE', '/api/users/' + tmpUserId, null, T);
    if (tmpUnitId) await api('DELETE', '/api/units/' + tmpUnitId, null, T);
  }

  console.log(`\n合计：${pass} 项通过${fail ? `，${fail} 项失败` : '，全部通过'}`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
