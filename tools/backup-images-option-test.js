'use strict';
/**
 * 备份「含 / 不含房产图片」选项隔离回归。
 * 临时库 + 临时端口，绝不触碰真实库与 data/images。
 */
const http = require('http');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const mysql = require('mysql2/promise');
const { readZip, readEntry } = require('../server/lib/xlsx.js');

const ROOT = path.resolve(__dirname, '..');
const PORT = 9038;
const DB = 'hls_bkopt_' + Date.now();
const BASE = 'http://127.0.0.1:' + PORT;
// 1x1 PNG，能通过服务端文件头校验
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

let pass = 0, fail = 0;
const ok = (cond, msg) => {
  if (cond) { pass++; console.log('  ok  ' + msg); }
  else { fail++; console.log('  FAIL ' + msg); }
};
const step = async (name, fn) => {
  console.log('\n[' + name + ']');
  try { await fn(); } catch (e) { fail++; console.log('  FAIL 抛出异常: ' + (e && e.stack || e)); }
};

function request(method, url, body, token, raw) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' };
    if (data) headers['Content-Length'] = data.length;
    if (token) headers.Authorization = 'Bearer ' + token;
    const req = http.request(BASE + url, { method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString('utf8')); } catch (e) { /* 二进制响应 */ }
        resolve({ status: res.statusCode, buf, data: json });
      });
    });
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitServer() {
  for (let i = 0; i < 100; i++) {
    try {
      const r = await request('GET', '/api/options');
      if (r.status && r.status < 500) return; // 401 也说明服务已在监听
    } catch (e) { /* 尚未监听 */ }
    await sleep(200);
  }
  throw new Error('服务启动超时');
}

function metaOf(buf) {
  const entries = readZip(buf);
  const meta = entries.get('backup.json');
  if (!meta) throw new Error('备份包缺少 backup.json');
  return { payload: JSON.parse(readEntry(buf, meta).toString('utf8')), entries: [...entries.keys()] };
}

(async () => {
  let server = null, conn = null;
  try {
    console.log('准备临时库 ' + DB + ' / 端口 ' + PORT);
    conn = await mysql.createConnection({ host: '127.0.0.1', port: 3306, user: 'root', password: '' });
    await conn.query('CREATE DATABASE `' + DB + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
    await conn.end(); conn = null;

    const env = Object.assign({}, process.env, { DB_NAME: DB, PORT: String(PORT) });
    const init = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'init-db.js')], { cwd: ROOT, env, encoding: 'utf8' });
    if (init.status !== 0) throw new Error('init-db 失败: ' + (init.stderr || init.stdout));

    server = spawn(process.execPath, [path.join(ROOT, 'server', 'server.js')], {
      cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    server.stdout.on('data', (d) => { const s = String(d); if (/错误|Error|监听|启动|端口/.test(s)) process.stdout.write('[server] ' + s); });
    server.stderr.on('data', (d) => process.stderr.write('[server-err] ' + String(d)));
    await waitServer();

    let token = '';
    await step('登录与测试数据', async () => {
      const lr = await request('POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
      if (lr.status !== 200 || !lr.data || !lr.data.token) {
        console.log('  登录响应诊断: status=' + lr.status + ' body=' + lr.buf.toString('utf8').slice(0, 400));
      }
      ok(lr.status === 200, '管理员登录成功');
      token = lr.data && lr.data.token;
      ok(!!token, '拿到登录 token');

      const ur = await request('POST', '/api/units', { name: '备份测试分局', shortName: '备份分局' }, token);
      ok(ur.status === 200, '建单位成功: ' + JSON.stringify(ur.data && ur.data.error || ''));

      const ar = await request('POST', '/api/assets', {
        name: '备份图片选项测试资产', unit: '备份测试分局', assetNo: 'BK-IMG-001',
        useStatus: '自用', category: '办公用房', purpose: '办公', hasTitle: '有产权', area: 100,
      }, token);
      ok(ar.status === 200, '建资产成功: ' + JSON.stringify(ar.data && ar.data.error || ''));
      global.__aid = ar.data && ar.data.asset && ar.data.asset.id;

      const ir = await request('POST', '/api/assets/' + global.__aid + '/images', {
        name: '测试图片', label: '正面', data: PNG, w: 1, h: 1,
      }, token);
      ok(ir.status === 200, '上传图片成功: ' + JSON.stringify(ir.data && ir.data.error || ''));
    });

    let noImgBuf = null, withImgBuf = null;
    await step('images=0 备份：不含图片元信息与文件', async () => {
      const r = await request('GET', '/api/backup?unit=__all__&images=0', undefined, token);
      ok(r.status === 200, '备份接口返回 200');
      const m = metaOf(r.buf);
      ok(m.payload.options && m.payload.options.images === false, 'payload.options.images=false');
      ok(Array.isArray(m.payload.data.images) && m.payload.data.images.length === 0, 'data.images 为空数组');
      ok(m.payload.counts.images === 0 && m.payload.counts.imageFiles === 0, 'counts 中图片计数为 0');
      ok(!m.entries.some((n) => n.indexOf('images/') === 0), 'ZIP 内无 images/ 条目');
      noImgBuf = r.buf;
    });

    await step('images=1 备份：图片元信息与文件齐全', async () => {
      const r = await request('GET', '/api/backup?unit=__all__&images=1', undefined, token);
      ok(r.status === 200, '备份接口返回 200');
      const m = metaOf(r.buf);
      ok(!m.payload.options || m.payload.options.images !== false, 'payload 未标记排除图片');
      ok(m.payload.data.images.length === 1, 'data.images 含 1 条');
      ok(m.payload.counts.imageFiles === 1, 'counts.imageFiles=1');
      ok(m.entries.some((n) => n.indexOf('images/') === 0), 'ZIP 内含 images/ 条目');
      withImgBuf = r.buf;
      ok(noImgBuf.length < withImgBuf.length, '不含图片的备份包更小');
    });

    await step('缺省参数与 format=json 兼容', async () => {
      const r = await request('GET', '/api/backup?unit=__all__', undefined, token);
      ok(r.status === 200, '缺省 images 参数返回 200');
      ok(metaOf(r.buf).payload.data.images.length === 1, '缺省仍含图片（向后兼容）');

      const j = await request('GET', '/api/backup?unit=__all__&format=json&images=0', undefined, token);
      ok(j.status === 200, 'format=json&images=0 返回 200');
      const p = JSON.parse(j.buf.toString('utf8'));
      ok(p.options && p.options.images === false && p.data.images.length === 0, '纯 JSON 同样排除图片');
    });

    await step('恢复不含图片的备份：不动现有图片', async () => {
      const before = await request('GET', '/api/assets/' + global.__aid + '/images', undefined, token);
      ok(before.data && before.data.images && before.data.images.length === 1, '恢复前图片 1 张');

      const begin = await request('POST', '/api/restore/upload/begin', { total: noImgBuf.length, name: 'noimg.zip' }, token);
      ok(begin.status === 200, '开启恢复会话');
      const id = begin.data.id;
      const CH = 8 * 1024 * 1024;
      for (let off = 0; off < noImgBuf.length; off += CH) {
        const part = noImgBuf.subarray(off, Math.min(off + CH, noImgBuf.length));
        const cr = await request('POST', '/api/restore/upload/chunk', { id, content: part.toString('base64') }, token);
        ok(cr.status === 200, '分块上传成功');
      }
      const pv = await request('POST', '/api/restore/upload/preview', { id }, token);
      ok(pv.status === 200 && pv.data.allowed === true, '预览校验通过');
      ok(pv.data.options && pv.data.options.images === false, '预览返回 options.images=false');

      const fin = await request('POST', '/api/restore/upload/finish', { id, mode: 'merge' }, token);
      ok(fin.status === 200, '触发后台恢复');
      for (let i = 0; i < 60; i++) {
        await sleep(300);
        const st = await request('GET', '/api/restore/upload/progress', undefined, token);
        if (st.data && !st.data.running) break;
      }
      const st = await request('GET', '/api/restore/upload/progress', undefined, token);
      ok(st.data && st.data.phase === 'done', '恢复完成: ' + (st.data && st.data.phase));
      ok(st.data && st.data.result && st.data.result.notes.some((n) => n.indexOf('不含房产图片') >= 0),
        '恢复结果提示本次未包含图片');

      const after = await request('GET', '/api/assets/' + global.__aid + '/images', undefined, token);
      ok(after.data && after.data.images && after.data.images.length === 1, '恢复后图片仍为 1 张（未被删除）');
    });
  } catch (e) {
    fail++;
    console.log('致命错误: ' + (e && e.stack || e));
  } finally {
    if (server && !server.killed) server.kill();
    try {
      const c = await mysql.createConnection({ host: '127.0.0.1', port: 3306, user: 'root', password: '' });
      await c.query('DROP DATABASE IF EXISTS `' + DB + '`');
      await c.end();
    } catch (e) { /* 清理失败不影响结论 */ }
    console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
    process.exit(fail ? 1 : 0);
  }
})();
