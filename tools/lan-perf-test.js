'use strict';
/**
 * 自检：局域网传输优化 + 导出 431 修复
 * 用法：node tools/lan-perf-test.js                 （默认 http://127.0.0.1:8789）
 *      BASE=http://127.0.0.1:9026 node tools/lan-perf-test.js
 *      CRED_FILE=<json> 可覆盖 { adminPass }
 *
 * 覆盖：大 JSON gzip、小响应不压缩、静态资源 ETag/304、图片缓存、
 *       POST 导出上千个 ID、GET 长 URL 会失败（复现 431）、GET 兼容、权限校验。
 * 需要库里已有较多资产（建议 ≥ 1000 条）才能体现压缩收益。
 */
const http = require('http');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');

const BASE = process.env.BASE || 'http://127.0.0.1:8789';
let CRED = {};
try {
  const f = process.env.CRED_FILE || path.join(os.tmpdir(), 'bk-cred.json');
  if (fs.existsSync(f)) CRED = JSON.parse(fs.readFileSync(f, 'utf8'));
} catch (e) { /* 用内置默认口令 */ }
const ADMIN_PWD = CRED.adminPass || 'admin123';

let pass = 0, fail = 0;
const check = (n, c, extra) => {
  if (c) { pass++; console.log(`  ✓ ${n}`); }
  else { fail++; console.log(`  ✗ ${n}${extra === undefined ? '' : ' → ' + JSON.stringify(extra)}`); }
};
const section = (t) => console.log(`\n[${t}]`);

/** 直接用 http 模块发请求，拿原始响应字节（fetch 会自动解压 gzip，测不了压缩比） */
function req(method, p, headers, body) {
  return new Promise((resolve, reject) => {
    const u = new URL(BASE + p);
    const r = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
      headers: Object.assign({}, headers, body ? { 'Content-Length': Buffer.byteLength(body) } : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
    });
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

(async () => {
  console.log(`局域网提速自检 —— ${BASE}`);
  const lr = await req('POST', '/api/auth/login', { 'Content-Type': 'application/json' },
    JSON.stringify({ username: 'admin', password: ADMIN_PWD }));
  const lj = JSON.parse(lr.buf.toString('utf8'));
  if (!lj.token) { console.log('无法登录，终止'); process.exit(1); }
  const H = { Authorization: 'Bearer ' + lj.token };
  const J = { 'Content-Type': 'application/json' };

  section('大 JSON 压缩（地图 / 预览页全量资产）');
  const big = '/api/assets?pageSize=all&sort=rowNo&order=asc';
  const plain = await req('GET', big, H);
  check('不带 gzip 头时原样返回', plain.status === 200 && !plain.headers['content-encoding'], plain.status);
  const plainLen = plain.buf.length;
  const gz = await req('GET', big, Object.assign({}, H, { 'Accept-Encoding': 'gzip' }));
  check('带 gzip 头时返回 gzip', gz.status === 200 && gz.headers['content-encoding'] === 'gzip', gz.status + ' ' + gz.headers['content-encoding']);
  check('响应带 Vary: Accept-Encoding', /gzip|Accept-Encoding/i.test(gz.headers['vary'] || ''), gz.headers['vary']);
  let rows = 0;
  try { rows = JSON.parse(zlib.gunzipSync(gz.buf).toString('utf8')).rows.length; } catch (e) { /* 下面会失败 */ }
  const ratio = gz.buf.length ? plainLen / gz.buf.length : 0;
  console.log(`  资产 ${rows} 条｜未压缩 ${(plainLen / 1024).toFixed(0)}KB → gzip ${(gz.buf.length / 1024).toFixed(0)}KB（${ratio.toFixed(1)}×）`);
  check('解压后数据完整', rows > 0, rows);
  check('压缩比 ≥ 3 倍', ratio >= 3, ratio.toFixed(2));
  const health = await req('GET', '/api/health', { 'Accept-Encoding': 'gzip' });
  check('小响应不压缩（避免无谓 CPU）', health.status === 200 && !health.headers['content-encoding'], health.headers['content-encoding']);
  check('健康检查仍返回 JSON', JSON.parse(health.buf.toString('utf8')).ok === true);

  section('静态资源 ETag / 304');
  const home = await req('GET', '/', {});
  check('首页 200 且带 ETag', home.status === 200 && !!home.headers.etag, home.headers.etag);
  check('HTML 用 no-cache（内容一变立即生效）', /no-cache/.test(home.headers['cache-control'] || ''), home.headers['cache-control']);
  const home304 = await req('GET', '/', { 'If-None-Match': home.headers.etag });
  check('首页二次请求返回 304', home304.status === 304, home304.status);
  check('304 不传正文', home304.buf.length === 0, home304.buf.length);
  const bg = await req('GET', '/login-bg.jpg', {});
  check('背景图 200 且可长期缓存', bg.status === 200 && /max-age=86400/.test(bg.headers['cache-control'] || ''), bg.headers['cache-control']);
  const bg304 = await req('GET', '/login-bg.jpg', { 'If-None-Match': bg.headers.etag });
  check('背景图二次请求返回 304', bg304.status === 304, bg304.status);

  section('图片索引不再拼长 URL');
  const imgs = await req('GET', '/api/images?marked=yes', H);
  check('/api/images?marked=yes 返回 200', imgs.status === 200, imgs.status);
  check('返回图片索引对象', !!JSON.parse(imgs.buf.toString('utf8')).map);

  section('导出：POST 替代超长 GET');
  const all = JSON.parse(plain.buf.toString('utf8')).rows.map((a) => a.id);
  const idsParam = all.join(',');
  const longGet = await req('GET', '/api/export?format=xlsx&ids=' + encodeURIComponent(idsParam), H);
  check(`旧 GET 长 URL（${(idsParam.length / 1024).toFixed(0)}KB）会失败（431/414）`, longGet.status >= 400, longGet.status);
  const postBody = JSON.stringify({ format: 'xlsx', ids: idsParam });
  const post = await req('POST', '/api/export', Object.assign({}, H, J), postBody);
  check('POST 全选导出 200', post.status === 200, post.status);
  check('返回的是 xlsx（PK 魔数）', post.buf[0] === 0x50 && post.buf[1] === 0x4B, post.buf.slice(0, 2).toString('hex'));
  check('导出体积合理（>10KB）', post.buf.length > 10240, post.buf.length);
  const postNoIds = await req('POST', '/api/export', Object.assign({}, H, J), JSON.stringify({ format: 'xlsx', pageSize: 'all' }));
  check('POST 筛选导出（无 ids）200', postNoIds.status === 200, postNoIds.status);
  const shortGet = await req('GET', '/api/export?format=xlsx&ids=' + encodeURIComponent(all.slice(0, 3).join(',')), H);
  check('GET 旧接口仍兼容（少量 ids）', shortGet.status === 200, shortGet.status);
  const noAuth = await req('POST', '/api/export', J, JSON.stringify({ format: 'xlsx' }));
  check('未登录 POST 401', noAuth.status === 401, noAuth.status);
  const bad = await req('POST', '/api/export', Object.assign({}, H, J), '{oops');
  check('非法 JSON 400', bad.status === 400, bad.status);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
