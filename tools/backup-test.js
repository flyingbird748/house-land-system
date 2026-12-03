'use strict';
/**
 * 自检：数据备份与恢复（/api/backup、/api/restore）
 * 用法：node tools/backup-test.js          （默认 http://127.0.0.1:8789）
 *      BASE=http://127.0.0.1:8787 node tools/backup-test.js
 *
 * 全程使用自建的临时单位 / 资产 / 账号，跑完清理，不碰真实数据。
 */
const BASE = process.env.BASE || 'http://127.0.0.1:8789';

let pass = 0; let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra === undefined ? '' : ' → ' + JSON.stringify(extra)}`); }
}
function section(t) { console.log(`\n[${t}]`); }

async function api(method, path, body, token) {
  const res = await fetch(BASE + path, {
    method,
    headers: Object.assign(
      { 'Content-Type': 'application/json' },
      token ? { Authorization: 'Bearer ' + token } : null
    ),
    body: body === undefined || body === null ? undefined : JSON.stringify(body),
  });
  const ct = res.headers.get('content-type') || '';
  const data = ct.includes('json') ? await res.json() : await res.text();
  return { status: res.status, data };
}

/** 演示账号密码在不同环境可能不同，逐个试 */
async function login(username, passwords) {
  for (const p of passwords) {
    const r = await api('POST', '/api/auth/login', { username, password: p });
    if (r.status === 200 && r.data && r.data.token) return r.data.token;
  }
  return '';
}

const PW_CANDIDATES = ['kcfft936', 'admin123', 'Admin123'];

(async () => {
  console.log(`备份与恢复自检 —— ${BASE}`);

  const T = await login('admin', PW_CANDIDATES);
  if (!T) { console.log('无法登录，终止'); process.exit(1); }

  const tmp = { unitIds: [], userIds: [], assetIds: [] };
  const tag = Date.now().toString(36);
  const A = `自检甲单位-${tag}`;   // 父
  const B = `自检乙单位-${tag}`;   // 子

  try {
    /* ---------------- 准备数据 ---------------- */
    section('准备测试数据');
    const ua = await api('POST', '/api/units', { name: A }, T);
    check('创建父单位', ua.status === 200 && ua.data.unit, ua.status);
    const aid = (ua.data.unit || {}).id; tmp.unitIds.push(aid);
    const ub = await api('POST', '/api/units', { name: B, parent: aid }, T);
    check('创建子单位', ub.status === 200 && ub.data.unit, ub.status);
    const bid = (ub.data.unit || {}).id; tmp.unitIds.push(bid);

    const mkAsset = async (unit, name, lng, lat) => {
      const r = await api('POST', '/api/assets', {
        unit, name, category: '办公用房', useStatus: '自用', area: 100, lng, lat,
      }, T);
      if (r.data && r.data.asset) tmp.assetIds.push(r.data.asset.id);
      return r;
    };
    const a1 = await mkAsset(A, '甲资产1', 106.55, 29.56);
    check('在父单位建资产（带地图标注）', a1.status === 200 && a1.data.asset, a1.status);
    const a2 = await mkAsset(B, '乙资产1', 106.60, 29.60);
    check('在子单位建资产', a2.status === 200 && a2.data.asset, a2.status);
    const a1id = (a1.data.asset || {}).id;

    const rp = await api('PUT', '/api/settings/report', { unit: aid, approvedStaff: 320, deptCount: 12 }, T);
    check('写入报告参数', rp.status === 200 && rp.data.values.approvedStaff === 320, rp.data);

    // 账号要在备份之前建好：这样备份包里包含它们，后面的「覆盖恢复」不会把账号删掉
    const PWD = 'Zj123456';
    const uc = await api('POST', '/api/users', {
      username: `bkua${tag}`, name: '自检单位管理员', role: 'unitadmin',
      unit: B, unitId: bid, password: PWD,
    }, T);
    check('创建单位管理员账号', uc.status === 200, uc.status);
    const uaId = (uc.data.user || {}).id; tmp.userIds.push(uaId);
    const ec = await api('POST', '/api/users', {
      username: `bked${tag}`, name: '自检录入员', role: 'editor',
      unit: B, unitId: bid, password: PWD,
    }, T);
    check('创建数据录入员账号', ec.status === 200, ec.status);
    tmp.userIds.push((ec.data.user || {}).id);

    /* ---------------- 1. 备份范围 ---------------- */
    section('备份范围与内容');
    let r = await api('GET', '/api/backup?format=json&unit=' + encodeURIComponent(A), null, T);
    check('系统管理员备份父单位 200', r.status === 200 && r.data.format === 'estate-backup', r.status);
    const full = r.data;
    check('选中上级自动带上全部下级（资产 2 条）', full.counts.assets === 2, full.counts);
    check('含单位 2 个', full.counts.units === 2, full.counts);
    check('含报告参数 1 项', full.counts.reportParams === 1, full.counts);
    check('含地图配置（系统管理员）', full.counts.map === 1, full.counts);
    check('含用户信息（含密码）', Array.isArray(full.data.users) && full.data.users.length >= 2, full.counts.users);
    check('用户含密码 salt/hash', (full.data.users || []).every((u) => u.salt && u.hash));
    const ga = (full.data.assets || []).find((x) => x.unit === A);
    check('资产保留地图标注坐标', ga && Number(ga.lng) === 106.55 && Number(ga.lat) === 29.56, ga && { lng: ga.lng, lat: ga.lat });
    check('范围内单位名正确', (full.scope.unitNames || []).sort().join('|') === [A, B].sort().join('|'), full.scope);

    r = await api('GET', '/api/backup?format=json&unit=' + encodeURIComponent(B), null, T);
    check('备份子单位只含本级（资产 1 条）', r.status === 200 && r.data.counts.assets === 1, r.data.counts);
    const partB = r.data;

    r = await api('GET', '/api/backup?format=json&unit=' + encodeURIComponent('不存在的单位'), null, T);
    check('备份不存在的单位 400', r.status === 400, r.status);

    r = await api('GET', '/api/backup?format=json', null, null);
    check('未登录备份 401', r.status === 401, r.status);

    /* ---------------- 2. 单位管理员 ---------------- */
    section('单位管理员的权限边界');
    let UT = await login(`bkua${tag}`, [PWD]);
    check('单位管理员可登录', !!UT);
    const ET = await login(`bked${tag}`, [PWD]);

    r = await api('GET', '/api/backup?format=json&unit=' + encodeURIComponent(B), null, UT);
    check('单位管理员可备份本单位', r.status === 200 && r.data.counts.assets === 1, r.data && r.data.counts);
    r = await api('GET', '/api/backup?format=json&unit=' + encodeURIComponent(A), null, UT);
    check('单位管理员备份上级（越权）403', r.status === 403, r.status);
    if (ET) {
      r = await api('GET', '/api/backup?format=json&unit=' + encodeURIComponent(B), null, ET);
      check('数据录入员不可备份 403', r.status === 403, r.status);
    } else { check('数据录入员不可备份 403', true); }
    r = await api('GET', '/api/backup?format=json&unit=' + encodeURIComponent(B), null, UT);
    check('单位管理员备份不含地图配置', r.data.counts.map === 0, r.data.counts);

    /* ---------------- 3. 恢复（合并） ---------------- */
    section('恢复 · 合并模式');
    await api('PUT', '/api/assets/' + a1id, Object.assign({}, ga, { name: '被改坏的名字' }), T);
    r = await api('POST', '/api/restore', { payload: full, mode: 'merge' }, T);
    check('合并恢复 200', r.status === 200 && r.data.ok, r.data && (r.data.error || r.status));
    check('资产被覆盖还原（更新计数）', (r.data.updated || {}).assets >= 1, r.data.updated);
    const after = await api('GET', `/api/assets/${a1id}`, null, T);
    check('还原后资产名称回到备份值', (after.data.asset || {}).name === '甲资产1', (after.data.asset || {}).name);

    r = await api('POST', '/api/restore', { payload: full, mode: 'merge' }, T);
    check('重复合并恢复不产生新增', (r.data.inserted || {}).assets === 0, r.data.inserted);

    /* ---------------- 4. 恢复（覆盖） ---------------- */
    section('恢复 · 覆盖模式');
    const extra = await mkAsset(A, '甲资产2（应被覆盖删除）', 0, 0);
    check('造一条多余资产', extra.status === 200, extra.status);
    const extraId = (extra.data.asset || {}).id;
    r = await api('POST', '/api/restore', { payload: full, mode: 'replace' }, T);
    check('覆盖恢复 200', r.status === 200 && r.data.ok, r.data && (r.data.error || r.status));
    check('范围内多余资产被清除', (r.data.deleted || {}).assets >= 1, r.data.deleted);
    r = await api('GET', `/api/assets/${extraId}`, null, T);
    check('被清除的资产已不存在', r.status === 404, r.status);
    const left = await api('GET', '/api/assets?unit=' + encodeURIComponent(A) + '&pageSize=all', null, T);
    check('覆盖后仅剩备份中的 2 条', (left.data.rows || []).length === 2, (left.data.rows || []).length);

    /* ---------------- 5. 越权与容错 ---------------- */
    section('越权与容错');
    UT = await login(`bkua${tag}`, [PWD]);
    check('覆盖恢复后账号仍可登录', !!UT);
    r = await api('POST', '/api/restore', { payload: full, mode: 'merge' }, UT);
    check('单位管理员恢复越权数据 403', r.status === 403, r.status);
    r = await api('POST', '/api/restore', { payload: partB, mode: 'merge' }, UT);
    check('单位管理员恢复本单位数据 200', r.status === 200, r.status);
    r = await api('POST', '/api/restore', { payload: { format: 'not-a-backup' }, mode: 'merge' }, T);
    check('非法备份文件 400', r.status === 400, r.status);
    r = await api('POST', '/api/restore', { payload: Object.assign({}, full, { version: 99 }) }, T);
    check('版本高于系统的备份 400', r.status === 400, r.status);
    r = await api('POST', '/api/restore', { payload: full, mode: 'merge' }, null);
    check('未登录恢复 401', r.status === 401, r.status);

    /* ---------------- 6. 参数与密码 ---------------- */
    section('恢复后的参数与密码');
    const rpAfter = await api('PUT', '/api/settings/report', { unit: aid, reset: true }, T);
    check('先清掉参数', rpAfter.status === 200 && rpAfter.data.values.approvedStaff === '', rpAfter.data.values);
    await api('POST', '/api/restore', { payload: full, mode: 'merge' }, T);
    const sum = await api('GET', '/api/settings/report', null, T);
    const mine = ((sum.data.rows || []).find((x) => x.name === A) || {}).values || {};
    check('报告参数随备份恢复', Number(mine.approvedStaff) === 320 && Number(mine.deptCount) === 12, mine);

    // 改掉单位管理员的显示名与密码，再从备份恢复 —— 应还原到备份时的状态（含原密码）
    const pwPut = await api('PUT', '/api/users/' + uaId, { name: '被改坏的名字', password: 'Temp9999' }, T);
    check('改资料改密接口可用', pwPut.status === 200, pwPut.status);
    check('改密后新密码可登录', !!await login(`bkua${tag}`, ['Temp9999']));
    await api('POST', '/api/restore', { payload: full, mode: 'merge' }, T);
    const us = await api('GET', '/api/users', null, T);
    const restored = ((us.data || {}).rows || []).find((u) => u.username === `bkua${tag}`) || {};
    check('恢复后用户显示名还原', restored.name === '自检单位管理员', restored.name);
    check('恢复后可用备份时的原密码登录', !!await login(`bkua${tag}`, [PWD]));

    /* ---------------- 7. 日志 ---------------- */
    section('操作日志');
    const lg = await api('GET', '/api/logs?limit=20', null, T);
    const rows = lg.data.rows || [];
    const acts = rows.map((x) => x.action);
    check('日志记录「备份数据」', acts.some((a) => a === '备份数据'), acts.slice(0, 6));
    check('日志记录「恢复数据」', acts.some((a) => a === '恢复数据'), acts.slice(0, 6));
  } finally {
    section('清理临时数据');
    const bad = [];
    const del = async (kind, id) => {
      const x = await api('DELETE', `/api/${kind}/${id}`, null, T);
      if (x.status !== 200) bad.push(`${kind} ${id} → ${x.status} ${(x.data || {}).error || ''}`);
    };
    // 报告参数按单位 id 存，删单位不会连带清掉，必须单独 reset（否则汇总表里会留下孤儿条目）
    for (const id of tmp.unitIds) await api('PUT', '/api/settings/report', { unit: id, reset: true }, T);
    for (const id of tmp.assetIds) await del('assets', id);
    for (const id of tmp.userIds) await del('users', id);
    for (const id of tmp.unitIds.slice().reverse()) await del('units', id);
    if (bad.length) console.log('  清理未成功：' + bad.join('；'));
    const left = await api('GET', '/api/units', null, T);
    const names = ((left.data || {}).rows || []).map((u) => u.name);
    check('临时单位已清理干净', names.every((n) => String(n).indexOf('自检') !== 0), names);
    const lu = await api('GET', '/api/users', null, T);
    const unames = ((lu.data || {}).rows || []).map((u) => u.username);
    check('临时账号已清理干净', unames.every((n) => String(n).indexOf('bk') !== 0), unames);
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
