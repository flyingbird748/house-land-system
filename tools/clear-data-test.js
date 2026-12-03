'use strict';
/**
 * 自检：清除数据 / 恢复出厂设置（POST /api/system/clear）
 *
 *   BASE=http://127.0.0.1:19002 WORKDIR=/tmp/xxx node tools/clear-data-test.js
 *
 * ⚠️ 这个接口会清空整库，请在**独立的临时数据库 / 临时工作目录**里跑，
 *    绝对不要指向有真实数据的服务。WORKDIR 可选，用于校验磁盘图片目录也被清掉。
 *    全程使用自建的临时单位 / 资产 / 账号，跑完由被测接口自己清空。
 */
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:8789';
const WORKDIR = process.env.WORKDIR || '';
const CONFIRM = 'CLEAR-ALL-DATA';
const PW_CANDIDATES = ['kcfft936', 'admin123', 'Admin123'];

let pass = 0; let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra === undefined ? '' : ' → ' + JSON.stringify(extra)}`); }
}
function section(t) { console.log(`\n[${t}]`); }

async function api(method, urlPath, body, token) {
  const res = await fetch(BASE + urlPath, {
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

async function login(username, passwords) {
  for (const p of passwords) {
    const r = await api('POST', '/api/auth/login', { username, password: p });
    if (r.status === 200 && r.data && r.data.token) return r.data.token;
  }
  return '';
}

(async () => {
  console.log(`清除数据自检 —— ${BASE}`);
  const tag = Date.now().toString(36);
  const A = `清除自检甲-${tag}`;
  const B = `清除自检乙-${tag}`;
  const UA = `clrua${tag}`;
  const PWD = 'Zj123456';

  const T = await login('admin', PW_CANDIDATES);
  if (!T) { console.log('无法用默认管理员登录，终止'); process.exit(1); }

  try {
    /* ---------------- 准备数据 ---------------- */
    section('准备测试数据');
    const ua = await api('POST', '/api/units', { name: A }, T);
    const aid = (ua.data && ua.data.unit || {}).id;
    check('创建父单位', ua.status === 200 && !!aid, ua.status);
    const ub = await api('POST', '/api/units', { name: B, parent: aid }, T);
    const bid = (ub.data && ub.data.unit || {}).id;
    check('创建子单位', ub.status === 200 && !!bid, ub.status);

    const a1 = await api('POST', '/api/assets', {
      unit: A, name: '甲资产1', category: '办公用房', useStatus: '自用', area: 100, lng: 106.55, lat: 29.56,
    }, T);
    check('建资产（带地图标注）', a1.status === 200 && !!(a1.data && a1.data.asset), a1.status);
    await api('POST', '/api/assets', {
      unit: B, name: '乙资产1', category: '办公用房', area: 80,
    }, T);

    const rp = await api('PUT', '/api/settings/report', { unit: aid, approvedStaff: 320, deptCount: 12 }, T);
    check('写入报告参数', rp.status === 200, rp.status);

    const mp = await api('PUT', '/api/settings/map', {
      provider: 'tmap', keys: { tmap: 'TEST-KEY-SHOULD-BE-CLEARED', tianditu: 'TEST-TDT-KEY' },
    }, T);
    check('写入地图 KEY', mp.status === 200, mp.status);
    const mpBefore = await api('GET', '/api/settings/map', null, T);
    check('地图 KEY 确实已保存',
      ((mpBefore.data && mpBefore.data.map || {}).keys || {}).tmap === 'TEST-KEY-SHOULD-BE-CLEARED',
      mpBefore.data && mpBefore.data.map);

    const uc = await api('POST', '/api/users', {
      username: UA, name: '自检单位管理员', role: 'unitadmin', unit: B, unitId: bid, password: PWD,
    }, T);
    check('创建单位管理员账号', uc.status === 200, uc.status);

    // 造一条带唯一标记的审计日志，清除后应不复存在（备份会写 target = 单位名的日志）
    await api('GET', '/api/backup?unit=' + encodeURIComponent(A), null, T);

    // 磁盘图片目录：造一个探针文件，清除后应连同目录一起消失
    const imagesDir = WORKDIR ? path.join(WORKDIR, 'data', 'images') : '';
    if (imagesDir) {
      try {
        const probe = path.join(imagesDir, 'clr-probe-' + tag);
        fs.mkdirSync(probe, { recursive: true });
        fs.writeFileSync(path.join(probe, 'fake.jpg'), 'fake');
      } catch (e) { console.log('  (图片探针创建失败，跳过磁盘校验) ' + e.message); }
    }

    /* ---------------- 权限与参数边界 ---------------- */
    section('权限与二次确认边界');
    let r = await api('POST', '/api/system/clear', { confirm: CONFIRM, password: 'admin123' }, null);
    check('未登录 401', r.status === 401, r.status);

    const UT = await login(UA, [PWD]);
    check('单位管理员可登录', !!UT, UT ? '' : 'login failed');
    r = await api('POST', '/api/system/clear', { confirm: CONFIRM, password: PWD }, UT);
    check('单位管理员 403', r.status === 403, r.status);

    r = await api('POST', '/api/system/clear', { confirm: 'WRONG', password: 'admin123' }, T);
    check('确认串错误 400', r.status === 400, r.status);
    r = await api('POST', '/api/system/clear', { confirm: CONFIRM, password: 'wrong-password' }, T);
    check('密码错误 403', r.status === 403, r.status);
    r = await api('POST', '/api/system/clear', { confirm: CONFIRM }, T);
    check('缺密码 400', r.status === 400, r.status);

    const still = await api('GET', '/api/backup', null, T);
    check('以上失败调用均未破坏数据',
      still.status === 200 && still.data.counts.assets >= 2,
      still.status === 200 ? still.data.counts : still.status);

    /* ---------------- 执行清除 ---------------- */
    section('执行清除');
    r = await api('POST', '/api/system/clear', { confirm: CONFIRM, password: 'admin123' }, T);
    check('清除接口 200', r.status === 200 && r.data.ok === true, r);
    check('返回清除前统计', !!(r.data.before && r.data.before.assets >= 2), r.data.before);
    check('要求重新登录', r.data.loginRequired === true, r.data.loginRequired);
    check('提示默认账号', (r.data.defaults || {}).username === 'admin', r.data.defaults);

    /* ---------------- 结果验证 ---------------- */
    section('清除结果');
    const old = await api('GET', '/api/units', null, T);
    check('旧令牌立即失效 401', old.status === 401, old.status);

    const T2 = await login('admin', ['admin123']);
    check('默认 admin / admin123 可重新登录', !!T2, T2 ? '' : 'login failed');
    if (!T2) throw new Error('默认账号无法登录，后续检查跳过');

    const units = await api('GET', '/api/units', null, T2);
    check('单位已清空', Array.isArray(units.data.rows) && units.data.rows.length === 0, units.data);
    const assets = await api('GET', '/api/assets', null, T2);
    check('资产已清空', Array.isArray(assets.data.rows) && assets.data.rows.length === 0, assets.data);
    const users = await api('GET', '/api/users', null, T2);
    check('用户只剩默认账号', Array.isArray(users.data.rows) && users.data.rows.length === 2, users.data);
    check('默认账号为 admin + unitadmin',
      (users.data.rows || []).map((u) => u.username).sort().join('|') === 'admin|unitadmin',
      (users.data.rows || []).map((u) => u.username));
    check('测试账号已删除', !(users.data.rows || []).some((u) => u.username === UA), users.data.rows);

    const map = await api('GET', '/api/settings/map', null, T2);
    const keys = ((map.data && map.data.map || {}).keys) || {};
    check('地图 KEY 已清除', !keys.tmap && !keys.tianditu, keys);
    check('地图服务商回到默认', (map.data.map || {}).provider === 'tmap', map.data.map);

    const bk = await api('GET', '/api/backup', null, T2);
    check('报告参数已清空', bk.status === 200 && bk.data.counts.reportParams === 0,
      bk.status === 200 ? bk.data.counts : bk.status);
    check('备份里资产/单位/用户计数为 0/0/2',
      bk.status === 200 && bk.data.counts.assets === 0
        && bk.data.counts.units === 0 && bk.data.counts.users === 2,
      bk.status === 200 ? bk.data.counts : bk.status);

    const logs = await api('GET', '/api/logs?limit=50', null, T2);
    const logRows = (logs.data && (logs.data.rows || logs.data.logs)) || [];
    check('保留一条「清除数据」审计记录',
      Array.isArray(logRows) && logRows.filter((x) => /清除数据/.test(x.action || '')).length === 1,
      Array.isArray(logRows) ? logRows.map((x) => x.action) : logs.data);
    check('清除前的操作日志已清空',
      Array.isArray(logRows) && !logRows.some((x) => String(x.target || '').includes(tag)),
      Array.isArray(logRows) ? logRows.map((x) => x.target) : logs.data);

    if (imagesDir && fs.existsSync(imagesDir)) {
      check('磁盘图片目录已清理', !fs.existsSync(path.join(imagesDir, 'clr-probe-' + tag)), imagesDir);
    } else if (imagesDir) {
      check('磁盘图片目录已清理', true);
    }

    /* ---------------- 幂等 / 可再次清除 ---------------- */
    section('全新系统可正常使用');
    const nu = await api('POST', '/api/units', { name: `清除后新建-${tag}` }, T2);
    check('清除后仍可新建单位', nu.status === 200 && !!(nu.data && nu.data.unit), nu.status);
  } catch (e) {
    fail++;
    console.log('  ✗ 异常：' + (e && e.stack || e));
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
