'use strict';
/**
 * 登录界面背景图片 —— 隔离回归测试。
 *
 * 临时库 + 临时端口 + 临时图片目录（LOGINBG_DIR），不碰真实数据、不往项目 data/ 写文件，
 * 跑完自动停服务 / 删库 / 删临时目录。
 * 运行：node tools/login-bg-test.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');

const ROOT = path.join(__dirname, '..');
const DB = 'house_land_loginbg_it';
const PORT = 9033;
const BASE = 'http://127.0.0.1:' + PORT;
const IMG_DIR = path.join(os.tmpdir(), 'wb_loginbg_it_' + process.pid);
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

let pass = 0, fail = 0, skip = 0;
function ok(c, m) { if (!c) throw new Error(m); }
function step(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { pass++; console.log('  ✓ ' + name); },
    (e) => { fail++; console.log('  ✗ ' + name + ' —— ' + e.message); }
  );
}
function env(extra) {
  return Object.assign({}, process.env, {
    DB_NAME: DB, PORT: String(PORT), HOST: '127.0.0.1', LOGINBG_DIR: IMG_DIR,
  }, extra || {});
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
    try { const r = await fetch(BASE + '/api/login-bg'); if (r.status) return; } catch (e) { /* 未就绪 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('服务未在 ' + ms + 'ms 内就绪');
}
async function get(pathname, headers) {
  return fetch(BASE + pathname, { headers: headers || {}, signal: AbortSignal.timeout(20000) });
}
async function post(pathname, body, headers, method) {
  return fetch(BASE + pathname, {
    method: method || 'POST', signal: AbortSignal.timeout(20000),
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
function dbCfg() {
  const c = { host: '127.0.0.1', port: 3306, user: 'root', password: '' };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'dbconfig.json'), 'utf8'));
    if (j.host) c.host = j.host;
    if (j.port) c.port = Number(j.port);
    if (j.user) c.user = j.user;
    if (j.password !== undefined) c.password = j.password;
  } catch (e) { /* 用默认值 */ }
  return c;
}

(async () => {
  let conn = null, server = null, token = '';
  try {
    console.log('登录背景接口隔离回归（临时库 ' + DB + ' / 端口 ' + PORT + '）');
    fs.mkdirSync(IMG_DIR, { recursive: true });
    conn = await mysql.createConnection(Object.assign(dbCfg(), { multipleStatements: true }));
    await conn.query('DROP DATABASE IF EXISTS `' + DB + '`');
    await run('tools/init-db.js');
    server = spawn(process.execPath, ['server/server.js'], { cwd: ROOT, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    server.stderr.on('data', (d) => process.stderr.write('[server] ' + d.toString()));
    await waitReady(20000);

    await step('未登录也能取到内置背景（200 JPEG + ETag）', async () => {
      const r = await get('/api/login-bg');
      ok(r.status === 200, 'status=' + r.status);
      ok((r.headers.get('content-type') || '').includes('image/jpeg'), '内置背景类型不对');
      const b = Buffer.from(await r.arrayBuffer());
      ok(b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff, '不是 JPEG');
      ok(!!r.headers.get('etag'), '缺 ETag');
      ok((r.headers.get('cache-control') || '').includes('no-cache'), '应为 no-cache，换图后立即生效');
    });
    await step('带 If-None-Match 返回 304 且不重传正文', async () => {
      const first = await get('/api/login-bg');
      const etag = first.headers.get('etag');
      await first.arrayBuffer();
      const r = await get('/api/login-bg', { 'If-None-Match': etag });
      ok(r.status === 304, 'status=' + r.status);
      ok((await r.arrayBuffer()).byteLength === 0, '304 仍带正文');
    });
    await step('管理接口未登录 401', async () => {
      const r = await get('/api/settings/login-bg');
      ok(r.status === 401, 'status=' + r.status);
    });
    await step('管理员登录', async () => {
      const r = await post('/api/auth/login', { username: 'admin', password: 'admin123' });
      const j = await r.json();
      token = j.token || (j.data && j.data.token) || '';
      ok(!!token, '无 token：' + JSON.stringify(j).slice(0, 160));
    });
    const H = () => ({ Authorization: 'Bearer ' + token });
    await step('默认状态 custom=false，返回大小与格式限制', async () => {
      const r = await get('/api/settings/login-bg', H());
      const j = await r.json();
      ok(r.status === 200 && j.custom === false, 'status=' + r.status + ' custom=' + j.custom);
      ok(j.maxSize === 5 * 1024 * 1024, 'maxSize 不对');
      ok(Array.isArray(j.allowed) && j.allowed.length === 4, '格式白名单不对');
    });
    await step('伪装文件（文本冒充图片）被拒绝 400', async () => {
      const r = await post('/api/settings/login-bg', { content: Buffer.from('<script>x</script>').toString('base64'), name: 'x.png' }, H());
      ok(r.status === 400, 'status=' + r.status);
    });
    await step('超限图片被拒绝 400', async () => {
      const big = Buffer.alloc(5 * 1024 * 1024 + 1, 0x41);
      big[0] = 0x89; big[1] = 0x50; big[2] = 0x4e; big[3] = 0x47;
      const r = await post('/api/settings/login-bg', { content: big.toString('base64'), name: 'big.png' }, H());
      ok(r.status === 400, 'status=' + r.status);
    });
    await step('上传合法 PNG 成功，公开接口立刻返回新图', async () => {
      const r = await post('/api/settings/login-bg', { content: PNG, name: '我的背景.png' }, H());
      const j = await r.json();
      ok(r.status === 200 && j.custom === true, 'status=' + r.status + ' ' + JSON.stringify(j).slice(0, 160));
      ok(j.info && j.info.mime === 'image/png' && j.info.name === '我的背景.png', '元数据不对');
      ok(fs.existsSync(path.join(IMG_DIR, 'login-bg.png')), '自定义图片未落盘');
      const g = await get('/api/login-bg');
      ok((g.headers.get('content-type') || '').includes('image/png'), '公开接口未返回 PNG');
      const b = Buffer.from(await g.arrayBuffer());
      ok(b[0] === 0x89 && b[1] === 0x50, '返回的不是 PNG');
    });
    await step('管理接口回读 custom=true', async () => {
      const j = await (await get('/api/settings/login-bg', H())).json();
      ok(j.custom === true && j.info && j.info.size > 0, '回读状态不对');
    });
    await step('换格式上传会清掉旧格式文件', async () => {
      const jpg = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwcJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPDs0NDT/wAALCAABAAEBAREA/8QAFAABAQAAAAAAAAAAAAAAAAAAAAT/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AmAA//9k=', 'base64');
      const r = await post('/api/settings/login-bg', { content: jpg.toString('base64'), name: 'b.jpg' }, H());
      ok(r.status === 200, 'status=' + r.status);
      ok(!fs.existsSync(path.join(IMG_DIR, 'login-bg.png')), '旧 PNG 未清理');
      ok(fs.existsSync(path.join(IMG_DIR, 'login-bg.jpg')), '新 JPG 未落盘');
    });
    await step('恢复默认：删除自定义文件、公开接口回内置 JPEG', async () => {
      const r = await post('/api/settings/login-bg', undefined, H(), 'DELETE');
      ok(r.status === 200, 'status=' + r.status);
      ok(!fs.existsSync(path.join(IMG_DIR, 'login-bg.jpg')), '自定义文件未删除');
      const g = await get('/api/login-bg');
      ok((g.headers.get('content-type') || '').includes('image/jpeg'), '未回退到内置背景');
    });
    await step('非系统管理员上传被拒绝（若存在单位管理员账号）', async () => {
      const lr = await post('/api/auth/login', { username: 'unitadmin', password: 'unitadmin123' });
      const lj = await lr.json();
      const t = lj.token || (lj.data && lj.data.token) || '';
      if (!t) { skip++; console.log('    （无单位管理员账号，跳过）'); return; }
      const r = await post('/api/settings/login-bg', { content: PNG, name: 'x.png' }, { Authorization: 'Bearer ' + t });
      ok(r.status === 403, 'status=' + r.status);
    });
    await step('前端产物与设置页已接入新接口', () => {
      const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
      ok(html.includes('/api/login-bg'), 'index.html 未接入公开背景接口');
      ok(html.includes('loginBgCard'), 'index.html 未包含登录背景设置卡片');
    });
  } catch (e) {
    fail++; console.log('  ✗ 准备/执行失败 —— ' + e.message);
  } finally {
    if (server) { try { server.kill(); } catch (e) { /* 忽略 */ } }
    if (conn) {
      try { await conn.query('DROP DATABASE IF EXISTS `' + DB + '`'); } catch (e) { /* 忽略 */ }
      try { await conn.end(); } catch (e) { /* 忽略 */ }
    }
    try { fs.rmSync(IMG_DIR, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
    console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败 / ' + skip + ' 跳过（临时库与临时目录已清理）');
    process.exit(fail ? 2 : 0);
  }
})();
