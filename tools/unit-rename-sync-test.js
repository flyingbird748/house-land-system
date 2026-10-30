'use strict';
/**
 * 单位改名级联同步自检：
 *   · 改单位全称后，资产台账「所属单位」同步更新（正常 / 异写 / unit_id 为空 三种历史数据）
 *   · 其他单位的资产不被误改
 *   · 绑定用户同步更新，且单位表本身同步改名
 *   · 改名 + 单位表更新在同一事务（撞名被拒时资产不会被误改，不留中间态）
 *   · 仅改简称、不改全称时不触发级联
 * 全程用「临时单位 + 临时资产 + 临时用户」，结束后清理还原，不污染真实数据。
 *
 * 用法：BASE=http://127.0.0.1:8791 node tools/unit-rename-sync-test.js
 *      DB_NAME=house_land
 */
const BASE = process.env.BASE || 'http://127.0.0.1:8791';
const DB_NAME = process.env.DB_NAME || 'house_land';
const mysql = require('mysql2/promise');

let pass = 0, fail = 0;
const failed = [];
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; failed.push(name); console.log('  ✗ ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); }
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
  const conn = await mysql.createConnection({
    host: '127.0.0.1', port: 3306, user: 'root', password: '', database: DB_NAME, charset: 'utf8mb4',
  });
  const T = await login('admin', ['admin123', 'admin123']);
  if (!T) { console.log('无法登录 admin，终止'); await conn.end(); process.exit(1); }

  const tag = Date.now().toString(36);
  const oldName = '同步自检全称-' + tag;
  const shortName = '同步自检简称-' + tag;
  const newName = oldName + '-改';
  const collideName = oldName + '-撞名';
  const otherUnit = '同步自检其他单位-' + tag;
  let unitId = '', collideId = '', userId = '';
  const assetIds = [];
  let otherAssetId = '';

  const mkAsset = async (unit, uid) => {
    const id = 'tast_' + tag + '_' + Math.random().toString(36).slice(2, 8);
    await conn.execute('INSERT INTO `assets` (`id`,`unit`,`unit_id`,`name`) VALUES (?,?,?,?)', [id, unit, uid, '自检资产']);
    return id;
  };

  try {
    section('准备临时数据');
    let r = await api('POST', '/api/units', { name: oldName, shortName }, T);
    check('创建临时单位', r.status === 200 && !!(r.data.unit || {}).id, r.data);
    unitId = (r.data.unit || {}).id || '';
    assetIds.push(await mkAsset(oldName, unitId));         // 正常：全称 + 正确 unit_id
    assetIds.push(await mkAsset(oldName + '异写', unitId)); // 异写：名称不一致，但 unit_id 正确
    assetIds.push(await mkAsset(oldName, ''));             // unit_id 为空，仅靠名称匹配
    otherAssetId = await mkAsset(otherUnit, 'other_' + tag); // 别的单位，确保不被误改
    userId = 'tusr_' + tag;
    await conn.execute(
      'INSERT INTO `users` (`id`,`username`,`name`,`role`,`unit`,`unit_id`,`salt`,`hash`) VALUES (?,?,?,?,?,?,?,?)',
      [userId, 'trename_' + tag, '自检用户', 'viewer', oldName, unitId, 'x', 'x']
    );
    check('已造 4 条资产 + 1 个绑定用户', true);

    section('改名级联');
    r = await api('PUT', '/api/units/' + unitId, { name: newName, shortName: shortName + '改' }, T);
    check('改名返回 200', r.status === 200, r.data);
    check('返回 renamed=true', !!(r.data && r.data.renamed));
    check('返回 syncedAssets=3', Number(r.data && r.data.syncedAssets) === 3, r.data);
    check('返回 syncedUsers=1', Number(r.data && r.data.syncedUsers) === 1, r.data);

    const [rows] = await conn.execute(
      'SELECT `id`,`unit`,`unit_id` FROM `assets` WHERE `id` IN (?,?,?,?)', [...assetIds, otherAssetId]
    );
    const m = Object.fromEntries(rows.map((x) => [x.id, x]));
    check('正常记录→新名且 unit_id 保留',
      m[assetIds[0]] && m[assetIds[0]].unit === newName && m[assetIds[0]].unit_id === unitId, m[assetIds[0]]);
    check('异写记录→新名（按 unit_id 纠正）',
      m[assetIds[1]] && m[assetIds[1]].unit === newName && m[assetIds[1]].unit_id === unitId, m[assetIds[1]]);
    check('unit_id 空记录→新名且补齐 unit_id',
      m[assetIds[2]] && m[assetIds[2]].unit === newName && m[assetIds[2]].unit_id === unitId, m[assetIds[2]]);
    check('其他单位资产未被误改',
      m[otherAssetId] && m[otherAssetId].unit === otherUnit, m[otherAssetId]);

    const [ur] = await conn.execute('SELECT `unit`,`unit_id` FROM `users` WHERE `id`=?', [userId]);
    check('绑定用户→新名且 unit_id 保留', ur[0] && ur[0].unit === newName && ur[0].unit_id === unitId, ur[0]);
    const [un] = await conn.execute('SELECT `name`,`short_name` FROM `units` WHERE `id`=?', [unitId]);
    check('units.name 已更新', un[0] && un[0].name === newName, un[0]);
    check('units.short_name 已更新', un[0] && un[0].short_name === shortName + '改', un[0]);

    section('可逆性与边界');
    r = await api('PUT', '/api/units/' + unitId, { name: oldName, shortName }, T);
    check('改回原名 200', r.status === 200, r.data);
    check('改回 syncedAssets=3', Number(r.data && r.data.syncedAssets) === 3, r.data);
    const [rows2] = await conn.execute('SELECT `id`,`unit` FROM `assets` WHERE `id` IN (?,?,?)', assetIds);
    check('改回后资产恢复原名', rows2.length === 3 && rows2.every((x) => x.unit === oldName), rows2);

    r = await api('PUT', '/api/units/' + unitId, { shortName: shortName + '乙' }, T);
    check('仅改简称 renamed=false', r.status === 200 && r.data && !r.data.renamed, r.data);
    check('仅改简称 syncedAssets=0', Number(r.data && r.data.syncedAssets) === 0, r.data);

    r = await api('POST', '/api/units', { name: collideName, shortName: shortName + '撞' }, T);
    collideId = (r.data.unit || {}).id || '';
    check('创建撞名单位', !!collideId, r.data);
    r = await api('PUT', '/api/units/' + unitId, { name: collideName, shortName }, T);
    check('改名撞名被拒 400', r.status === 400, { status: r.status, data: r.data });
    const [rows3] = await conn.execute('SELECT `id`,`unit` FROM `assets` WHERE `id` IN (?,?,?)', assetIds);
    check('撞名失败后资产未被误改', rows3.length === 3 && rows3.every((x) => x.unit === oldName), rows3);
  } finally {
    section('清理');
    if (assetIds.length) await conn.execute('DELETE FROM `assets` WHERE `id` IN (' + assetIds.map(() => '?').join(',') + ')', assetIds);
    if (otherAssetId) await conn.execute('DELETE FROM `assets` WHERE `id`=?', [otherAssetId]);
    if (userId) await conn.execute('DELETE FROM `users` WHERE `id`=?', [userId]);
    if (collideId) await api('DELETE', '/api/units/' + collideId, null, T);
    if (unitId) await api('DELETE', '/api/units/' + unitId, null, T);
    await conn.end();
    console.log('\n===== 结果：通过 ' + pass + ' / 失败 ' + fail + ' =====');
    if (failed.length) console.log('失败项：' + failed.join('、'));
    if (fail) process.exit(1);
  }
})().catch((e) => { console.error('脚本异常：', e); process.exit(1); });
