'use strict';
/**
 * 重启后的自检：确认「新前端页面」和「新后端接口」确实由新进程提供。
 *
 * 用法：node tools/restart-check.js <port> [oldPids]
 *   oldPids  重启前占用该端口的 PID，空格或逗号分隔；用于确认旧进程已被替换。
 * 退出码：0 全部通过；1 有未生效项。
 *
 * 说明：本文件只输出 ASCII，避免在 GBK 代码页的 cmd 窗口里出现中文乱码；
 *       面向用户的中文提示由 重启系统.bat 负责。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PORT = Number(process.argv[2]) || 0;
const OLD_PIDS = (process.argv[3] || '')
  .split(/[\s,]+/).filter(Boolean).map(Number).filter((n) => Number.isFinite(n) && n > 0);
const INDEX = path.join(ROOT, 'web', 'index.html');
const SRC = path.join(ROOT, 'web', 'src');
const SHELL = path.join(ROOT, 'web', 'shell.html');

const results = [];
function pass(name, detail) {
  results.push(true);
  console.log('  [OK]   ' + name + (detail ? ' - ' + detail : ''));
}
function fail(name, detail) {
  results.push(false);
  console.log('  [FAIL] ' + name + (detail ? ' - ' + detail : ''));
}
function sha1(buf) {
  return crypto.createHash('sha1').update(buf).digest('hex');
}

function request(pathname) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    const req = http.get({ host: '127.0.0.1', port: PORT, path: pathname, timeout: 4000 }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => finish({ status: res.statusCode, body: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => { req.destroy(); finish({ status: 0, body: Buffer.alloc(0) }); });
    req.on('error', () => finish({ status: 0, body: Buffer.alloc(0) }));
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealthy() {
  for (let i = 0; i < 20; i++) {
    const r = await request('/api/health');
    if (r.status === 200) return r;
    await sleep(500);
  }
  return { status: 0, body: Buffer.alloc(0) };
}

/** 读取 netstat 中监听本端口的 PID */
function listeningPids() {
  try {
    const out = execFileSync('netstat', ['-ano'], { encoding: 'latin1', windowsHide: true });
    const re = new RegExp(':' + PORT + '(?=\\s)');
    const pids = new Set();
    out.split(/\r?\n/).forEach((line) => {
      if (!/LISTENING/i.test(line) || !re.test(line)) return;
      const parts = line.trim().split(/\s+/);
      const pid = Number(parts[parts.length - 1]);
      if (pid > 0) pids.add(pid);
    });
    return [...pids];
  } catch (e) {
    return [];
  }
}

function finish() {
  const bad = results.filter((ok) => !ok).length;
  console.log('');
  if (bad) {
    console.log('CHECK FAILED: ' + bad + ' item(s) not effective. See server.log / restart-build.log.');
    process.exitCode = 1;
  } else {
    console.log('CHECK PASSED: new settings page and new API endpoints are live.');
  }
}

(async () => {
  console.log('Restart check - port ' + PORT + ' - ' + ROOT);
  if (!PORT) { fail('port argument', 'missing'); finish(); return; }

  // 1) 前端产物必须比所有源码新，且是最近 10 分钟内生成的
  if (!fs.existsSync(INDEX)) {
    fail('frontend rebuilt', 'web/index.html missing');
  } else {
    const builtAt = fs.statSync(INDEX).mtimeMs;
    let newest = 0;
    let newestName = '';
    if (fs.existsSync(SRC)) {
      fs.readdirSync(SRC).forEach((f) => {
        const m = fs.statSync(path.join(SRC, f)).mtimeMs;
        if (m > newest) { newest = m; newestName = 'web/src/' + f; }
      });
    }
    if (fs.existsSync(SHELL) && fs.statSync(SHELL).mtimeMs > newest) {
      newest = fs.statSync(SHELL).mtimeMs;
      newestName = 'web/shell.html';
    }
    const fresh = builtAt + 1000 >= newest;
    const recent = Date.now() - builtAt < 10 * 60 * 1000;
    if (fresh && recent) pass('frontend rebuilt', 'newest source: ' + (newestName || 'none'));
    else fail('frontend rebuilt', 'index.html is stale vs ' + newestName + ', fresh=' + fresh + ' recent=' + recent);
  }

  // 2) 服务健康
  const health = await waitHealthy();
  if (health.status === 200) pass('server responding', 'GET /api/health = 200');
  else fail('server responding', 'GET /api/health = ' + health.status + ' (see server.log)');

  // 3) 服务端返回的页面字节必须与刚构建的 web/index.html 完全一致
  const page = await request('/?_wbcheck=' + Date.now());
  const local = fs.existsSync(INDEX) ? fs.readFileSync(INDEX) : Buffer.alloc(0);
  if (page.status === 200 && local.length > 0 && sha1(page.body) === sha1(local)) {
    pass('serving latest page', 'sha1 ' + sha1(local).slice(0, 12) + ', ' + local.length + ' bytes');
  } else {
    fail('serving latest page', 'HTTP ' + page.status + ', bytes ' + page.body.length + ' vs local ' + local.length);
  }

  // 4) 新增接口必须已注册：401 未登录 / 200 均可；404 说明仍是旧进程
  const probes = [
    ['/api/map/offline/status', 'offline map status API'],
    ['/api/map/ping', 'online probe API'],
  ];
  for (const [url, label] of probes) {
    const r = await request(url);
    if (r.status === 404) fail(label + ' registered', 'HTTP 404 - old server process is still running');
    else if (r.status === 0) fail(label + ' registered', 'no response');
    else pass(label + ' registered', 'HTTP ' + r.status + ' (401 = needs login, expected)');
  }

  // 5) 旧进程确实已退出
  if (OLD_PIDS.length) {
    const cur = listeningPids();
    const left = cur.filter((p) => OLD_PIDS.indexOf(p) >= 0);
    if (left.length) fail('old process replaced', 'old PID still listening: ' + left.join(','));
    else if (!cur.length) fail('old process replaced', 'no listener found on port ' + PORT);
    else pass('old process replaced', 'new PID ' + cur.join(','));
  } else {
    pass('no old process', 'cold start');
  }

  finish();
})().catch((e) => {
  fail('check crashed', e.message);
  finish();
});
