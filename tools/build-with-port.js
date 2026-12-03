'use strict';
/**
 * 构建前端单文件 web/index.html。
 *
 * 历史背景：前端曾把默认端口写死为 const DEFAULT_PORT = 8787 / 8789，
 * 而 Windows 把 8700-8799 整段设为保留端口，普通进程无法 bind，
 * 本机只能换端口运行（estate-admin 9000、house-land-system 9001）。
 * 于是本脚本在构建前临时把端口「烤」进 01-core.js，构建完再还原。
 *
 * 现在 01-core.js 已改为同源相对路径（页面在哪个端口，API 就打哪个端口），
 * 不再需要烤端口，DEFAULT_PORT 已由 LEGACY_PORT 取代（仅 file:// 兜底）。
 * 为兼容启动脚本仍传 <port> 的调用方式，这里保留两种模式：
 *   1) 源码里是旧的 const DEFAULT_PORT = N;        → 临时改端口构建，之后还原；
 *   2) 源码里已是同源逻辑 const LEGACY_PORT = N;  → 直接构建，不碰源码。
 *
 * 用法：node tools/build-with-port.js [port]
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = path.join(__dirname, '..', 'web', 'src', '01-core.js');
const BUILD = path.join(__dirname, 'build.js');

const orig = fs.readFileSync(SRC, 'utf8');

const LEGACY_RE = /const DEFAULT_PORT\s*=\s*\d+\s*;/;
const SAME_ORIGIN_RE = /const LEGACY_PORT\s*=\s*\d+\s*;/;
const hasLegacy = LEGACY_RE.test(orig);
const hasSameOrigin = SAME_ORIGIN_RE.test(orig);

if (!hasLegacy && !hasSameOrigin) {
  console.error('[build-with-port] 01-core.js 里既没有 const DEFAULT_PORT = N; 也没有 const LEGACY_PORT = N;，');
  console.error('                   无法判断端口策略，已中止（请检查 web/src/01-core.js 的 API 定义段）。');
  process.exit(1);
}

/** 用子进程构建：build.js 内部失败会 process.exit(1)，子进程方式能保证 finally 里的还原一定执行 */
function runBuild() {
  const r = spawnSync(process.execPath, [BUILD], { stdio: 'inherit' });
  if (r.error) {
    console.error('[build-with-port] 构建失败:', r.error.message);
    return 1;
  }
  return r.status === 0 ? 0 : 1;
}

// ---- 模式 2：同源逻辑，构建产物与端口无关，直接构建 ----
if (hasSameOrigin && !hasLegacy) {
  console.log('[build-with-port] 前端已同源化（API 走相对路径），无需烤端口，直接构建...');
  process.exit(runBuild());
}

// ---- 模式 1：旧的写死端口，临时改写源码后再构建 ----
const port = parseInt(process.argv[2] || process.env.PORT || '', 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('用法: node tools/build-with-port.js <port>  （port 范围 1-65535）');
  process.exit(1);
}

let code = 0;
try {
  console.log(`[build-with-port] 临时将前端默认端口设为 ${port} 并构建...`);
  fs.writeFileSync(SRC, orig.replace(LEGACY_RE, `const DEFAULT_PORT = ${port};`), 'utf8');
  code = runBuild();
} finally {
  // 无论如何都把源码还原，避免把端口改动带进版本库
  fs.writeFileSync(SRC, orig, 'utf8');
}
process.exit(code);
