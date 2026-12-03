'use strict';
/**
 * 备份恢复用户范围校验：unitId 与 unit 名称不一致时的回归。
 * 临时库 + 模块级调用，不启 HTTP 服务、不碰真实库。
 */
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');

const ROOT = path.resolve(__dirname, '..');
const DB = 'hls_bkuser_' + Date.now();
let pass = 0, fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ok  ' + msg); }
  else { fail++; console.log('  FAIL ' + msg); }
};

(async () => {
  let conn;
  try {
    conn = await mysql.createConnection({ host: '127.0.0.1', port: 3306, user: 'root', password: '' });
    await conn.query('CREATE DATABASE `' + DB + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    await conn.end(); conn = null;

    const env = Object.assign({}, process.env, { DB_NAME: DB });
    const init = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'init-db.js')], { cwd: ROOT, env, encoding: 'utf8' });
    if (init.status !== 0) throw new Error('init-db 失败: ' + (init.stderr || init.stdout));

    process.env.DB_NAME = DB;
    const orgcache = require('../server/lib/orgcache.js');
    const repo = require('../server/lib/repo.js');
    const backup = require('../server/lib/backup.js');
    await orgcache.refresh();

    const UA = 'unit_test_a', UB = 'unit_test_b', UC = 'unit_test_c';
    await repo.units.create({ id: UA, name: '甲单位', parent: '' });
    await repo.units.create({ id: UB, name: '乙单位', parent: UA });
    await repo.units.create({ id: UC, name: '丙单位', parent: '' });
    await orgcache.refresh();

    conn = await mysql.createConnection({ host: '127.0.0.1', port: 3306, user: 'root', password: '', database: DB });
    const mk = async (id, username, role, unitId, unit) => {
      await conn.query(
        'INSERT INTO users (id, username, name, role, unit, unit_id, salt, hash, disabled, created_at) VALUES (?,?,?,?,?,?,?,?,0,NOW())',
        [id, username, username, role, unit, unitId, 'salt', 'hash']
      );
    };
    await mk('user_a', 'ua', 'unitadmin', UA, '甲单位');       // 正常
    await mk('user_b', 'ub', 'editor', UA, '甲单位简称');      // 脏：名称不在子树，但 unitId 在本单位
    await mk('user_c', 'uc', 'editor', UB, '乙单位旧名');      // 脏：下级单位，名称是旧名
    await mk('user_x', 'ux', 'editor', UC, '甲单位');          // 越界：名称合法但 unitId 指向范围外
    await mk('user_admin', 'admin', 'admin', UA, '甲单位');    // 系统管理员挂在本单位（历史脏数据）
    await conn.end(); conn = null;
    await orgcache.refresh();

    const users = await repo.users.list();
    const me = users.find((u) => u.id === 'user_a');
    console.log('\n[备份筛选]');
    const payload = await backup.build(me, '');
    const names = payload.data.users.map((u) => u.id).sort();
    console.log('  导出用户:', names.join(','));
    ok(names.indexOf('user_a') >= 0 && names.indexOf('user_b') >= 0 && names.indexOf('user_c') >= 0,
      '本单位及下级用户都导出（即使 unit 名称是简称/旧名）');
    ok(names.indexOf('user_x') < 0, 'unitId 指向范围外的用户未导出');
    ok(names.indexOf('user_admin') < 0, '范围内挂的系统管理员账号未导出');

    console.log('\n[恢复校验]');
    const gate = await backup.inspectRestore(me, payload, { files: [] });
    ok(gate.allowed === true, '本单位备份可恢复（不再因简称误判越界）');
    ok(gate.bad.users === 0, 'bad.users = 0');

    const tampered = JSON.parse(JSON.stringify(payload));
    tampered.data.users.push(users.find((u) => u.id === 'user_x'));
    const gate2 = await backup.inspectRestore(me, tampered, { files: [] });
    ok(gate2.allowed === false && gate2.bad.users > 0, '手工塞入越界用户仍被整包拒绝');

    // 兼容早期备份：里面混进了系统管理员账号，不应整包拒绝，也不得被单位管理员写入
    const legacy = JSON.parse(JSON.stringify(payload));
    legacy.data.users.push(users.find((u) => u.id === 'user_admin'));
    const gate3 = await backup.inspectRestore(me, legacy, { files: [] });
    ok(gate3.allowed === true && gate3.bad.users === 0, '旧备份混入系统管理员账号不再整包拒绝');

    console.log('\n[恢复写入]');
    const r = await backup.restore(me, payload, { mode: 'merge' });
    ok(r.ok === true, '恢复成功');
    const after = await repo.users.list();
    const ub = after.find((u) => u.id === 'user_b');
    const uc = after.find((u) => u.id === 'user_c');
    ok(ub && ub.unitId === UA, '简称用户的 unitId 未被错误重映射');
    ok(uc && uc.unitId === UB, '旧名用户的 unitId 保持下级单位');

    const r2 = await backup.restore(me, legacy, { mode: 'merge' });
    ok(r2.ok === true && r2.skipped.users.some((s) => s.indexOf('系统管理员账号') >= 0),
      '旧备份里的系统管理员账号在写入时被跳过（防提权）');
  } catch (e) {
    fail++;
    console.log('致命错误: ' + (e && e.stack || e));
  } finally {
    try {
      const c = await mysql.createConnection({ host: '127.0.0.1', port: 3306, user: 'root', password: '' });
      await c.query('DROP DATABASE IF EXISTS `' + DB + '`');
      await c.end();
    } catch (e) { /* 清理失败不影响结论 */ }
    console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
    process.exit(fail ? 1 : 0);
  }
})();
