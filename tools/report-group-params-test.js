'use strict';
/**
 * 分析报告「区域组 / 自定义组」报告参数汇总隔离回归。
 * 临时库 + 临时端口，不动真实 settings.reportUnits。
 * 运行：node tools/report-group-params-test.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const mysql = require('mysql2/promise');

const ROOT = require('path').join(__dirname, '..');
const DB = 'house_land_report_group_it';
const PORT = 9037;
const BASE = 'http://127.0.0.1:' + PORT;
let pass = 0, fail = 0;
function ok(c, m) { if (!c) throw new Error(m); }
function step(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { pass++; console.log('  ✓ ' + name); },
    (e) => { fail++; console.log('  ✗ ' + name + ' —— ' + e.message); }
  );
}
function env(extra) {
  return Object.assign({}, process.env, { DB_NAME: DB, PORT: String(PORT), HOST: '127.0.0.1' }, extra || {});
}
function run(script) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [script], { cwd: ROOT, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { out += d.toString(); });
    p.on('close', (code) => code === 0 ? resolve(out) : reject(new Error(script + ' exit ' + code + ': ' + out.slice(-400))));
  });
}
async function waitReady(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(BASE + '/api/health'); if (r.status) return; } catch (e) { /* 未就绪 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('服务未在 ' + ms + 'ms 内就绪');
}
async function api(method, pathname, body, token) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch (e) { data = text; }
  return { status: res.status, data };
}
function valOf(rep, token) {
  const hit = ((rep && rep.values) || []).find((v) => v && (v.token === token || v.label === token));
  return hit ? String(hit.value) : '';
}
function dbCfg() {
  const c = { host: '127.0.0.1', port: 3306, user: 'root', password: '' };
  try {
    const j = JSON.parse(fs.readFileSync(ROOT + '/data/dbconfig.json', 'utf8'));
    if (j.host) c.host = j.host;
    if (j.port) c.port = Number(j.port);
    if (j.user) c.user = j.user;
    if (j.password !== undefined) c.password = j.password;
  } catch (e) { /* 默认 */ }
  return c;
}

(async () => {
  let conn = null, server = null;
  try {
    console.log('分组报告参数隔离回归（临时库 ' + DB + ' / 端口 ' + PORT + '）');
    conn = await mysql.createConnection(Object.assign(dbCfg(), { multipleStatements: true }));
    await conn.query('DROP DATABASE IF EXISTS `' + DB + '`');
    await run('tools/init-db.js');
    server = spawn(process.execPath, ['server/server.js'], { cwd: ROOT, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    server.stderr.on('data', (d) => process.stderr.write('[server] ' + d.toString()));
    await waitReady(20000);

    let token;
    await step('管理员登录并建两条不同单位的资产', async () => {
      const l = await api('POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
      token = l.data.token || (l.data.data && l.data.data.token);
      ok(!!token, '登录失败');
      for (const [name, unit] of [['甲单位资产', '甲单位'], ['乙单位资产', '乙单位']]) {
        const r = await api('POST', '/api/assets', { name, unit, assetNo: name }, token);
        ok(r.status === 200, '建资产失败: ' + JSON.stringify(r.data));
      }
    });
    await step('按单位录入报告参数', async () => {
      const a = await api('PUT', '/api/settings/report', {
        unit: 'v:甲单位', actualStaff: 100, approvedStaff: 90, deptCount: 6, officeCount: 2, asOf: '2026-08-31',
      }, token);
      ok(a.status === 200, '甲单位参数写入失败: ' + JSON.stringify(a.data));
      const b = await api('PUT', '/api/settings/report', {
        unit: 'v:乙单位', actualStaff: 50, approvedStaff: 70, deptCount: 3, officeCount: 4, asOf: '2026-09-30',
      }, token);
      ok(b.status === 200, '乙单位参数写入失败: ' + JSON.stringify(b.data));
    });
    await step('单单位报告取本单位参数', async () => {
      const r = await api('GET', '/api/report?unit=' + encodeURIComponent('甲单位'), undefined, token);
      ok(r.status === 200, '报告失败: ' + JSON.stringify(r.data));
      ok(valOf(r.data, '现有干部职工') === '100', '现有干部职工=' + valOf(r.data, '现有干部职工'));
      ok(r.data.meta.paramScope === 'unit', JSON.stringify(r.data.meta));
    });
    await step('区域组/自定义组：unit=甲,乙&unitMode=exact 按单位汇总', async () => {
      const r = await api('GET', '/api/report?unit=' + encodeURIComponent('甲单位,乙单位')
        + '&unitMode=exact&label=' + encodeURIComponent('测试区域组'), undefined, token);
      ok(r.status === 200, '报告失败: ' + JSON.stringify(r.data));
      ok(valOf(r.data, '现有干部职工') === '150', '现有干部职工=' + valOf(r.data, '现有干部职工'));
      ok(valOf(r.data, '编制人数') === '160', '编制人数=' + valOf(r.data, '编制人数'));
      ok(valOf(r.data, '科室数') === '9', '科室数=' + valOf(r.data, '科室数'));
      ok(valOf(r.data, '税务所数') === '6', '税务所数=' + valOf(r.data, '税务所数'));
      ok(/2026年9月30日/.test(valOf(r.data, '截止日期')), '截止日期=' + valOf(r.data, '截止日期'));
      ok(r.data.meta.paramScope === 'sum' && r.data.meta.paramCount === 2, JSON.stringify(r.data.meta));
      ok(r.data.meta.scopeLabel === '测试区域组', JSON.stringify(r.data.meta));
    });
    await step('未传 unitMode 时仍按「本单位+下级」展开', async () => {
      const r = await api('GET', '/api/report?unit=' + encodeURIComponent('甲单位,乙单位'), undefined, token);
      ok(r.status === 200, '报告失败');
      ok(valOf(r.data, '现有干部职工') === '150', '现有干部职工=' + valOf(r.data, '现有干部职工'));
    });
  } catch (e) {
    fail++; console.log('  ✗ 准备/执行失败 —— ' + e.stack);
  } finally {
    if (server) { try { server.kill(); } catch (e) { /* 忽略 */ } }
    if (conn) {
      try { await conn.query('DROP DATABASE IF EXISTS `' + DB + '`'); } catch (e) { /* 忽略 */ }
      try { await conn.end(); } catch (e) { /* 忽略 */ }
    }
    console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败（临时库已清理）');
    process.exit(fail ? 2 : 0);
  }
})();
