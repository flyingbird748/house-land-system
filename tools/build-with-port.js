'use strict';
/**
 * 构建时把前端写死的默认端口临时改成目标端口，重新生成单文件 web/index.html，
 * 之后立即把 01-core.js 还原回源码里的 canonical 端口（8787 / 8789）。
 *
 * 目的：本机 Windows 把 8700-8799 整段设为保留端口，普通进程无法 bind 8787/8789。
 * 启动脚本用本工具把端口烤进前端（同源相对路径自动生效），源码保持原样不被改坏。
 *
 * 用法：node tools/build-with-port.js <port>
 */
const fs = require('fs');
const path = require('path');

const port = parseInt(process.argv[2] || process.env.PORT || '', 10);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('用法: node tools/build-with-port.js <port>  （port 范围 1-65535）');
  process.exit(1);
}

const SRC = path.join(__dirname, '..', 'web', 'src', '01-core.js');
const orig = fs.readFileSync(SRC, 'utf8');

if (!/const DEFAULT_PORT\s*=\s*\d+\s*;/.test(orig)) {
  console.error('[build-with-port] 未能在 01-core.js 中定位 const DEFAULT_PORT = N;');
  process.exit(1);
}

const patched = orig.replace(/const DEFAULT_PORT\s*=\s*\d+\s*;/, `const DEFAULT_PORT = ${port};`);
fs.writeFileSync(SRC, patched, 'utf8');

let code = 0;
try {
  console.log(`[build-with-port] 临时将前端默认端口设为 ${port} 并构建...`);
  require('./build.js');
} catch (e) {
  console.error('[build-with-port] 构建失败:', e && e.message);
  code = 1;
} finally {
  // 无论如何都把源码还原，避免把端口改动带进版本库
  fs.writeFileSync(SRC, orig, 'utf8');
}
process.exit(code);
