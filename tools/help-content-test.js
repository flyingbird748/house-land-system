'use strict';
/**
 * 自检：帮助与感谢内容（GET/PUT /api/settings/help）
 * 用法：node tools/help-content-test.js          （默认 http://127.0.0.1:8789）
 *      BASE=http://127.0.0.1:9024 node tools/help-content-test.js
 *      CRED_FILE=<json> 可覆盖账号口令：{ adminPass, unitPass }
 *
 * 覆盖：默认内容、角色权限（仅系统管理员可写）、非法内容校验、保存持久化、
 *       其他角色可读、恢复默认。测试结束会把内容恢复为默认，不留痕。
 */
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
const UNIT_PWD = CRED.unitPass || 'unitadmin123';

let pass = 0; let fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra === undefined ? '' : ' → ' + JSON.stringify(extra)}`); }
};
const section = (t) => console.log(`\n[${t}]`);

async function login(username, password) {
  try {
    const r = await fetch(BASE + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const j = await r.json();
    return j && j.token ? j.token : '';
  } catch (e) { return ''; }
}

async function req(method, p, body, token) {
  const r = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = null;
  try { j = await r.json(); } catch (e) { /* 非 JSON 响应 */ }
  return { status: r.status, json: j };
}

(async () => {
  console.log(`帮助内容自检 —— ${BASE}`);
  const TA = await login('admin', ADMIN_PWD);
  const TU = await login('unitadmin', UNIT_PWD);
  if (!TA || !TU) { console.log('无法登录（需要 admin / unitadmin 默认账号），终止'); process.exit(1); }

  section('初始状态与角色');
  let r = await req('GET', '/api/settings/help', undefined, TA);
  check('系统管理员 GET 200', r.status === 200, r.status);
  check('canEdit=true', r.json && r.json.canEdit === true, r.json);
  check('未保存过时 content 为空对象', r.json && r.json.content && Object.keys(r.json.content).length === 0, r.json);
  r = await req('GET', '/api/settings/help', undefined, TU);
  check('单位管理员 GET 200 且 canEdit=false', r.status === 200 && r.json && r.json.canEdit === false, r.json);
  r = await req('GET', '/api/settings/help');
  check('未登录 GET 401', r.status === 401, r.status);

  section('写入权限');
  r = await req('PUT', '/api/settings/help', { content: { thanks: '越权写入' } }, TU);
  check('单位管理员 PUT 403', r.status === 403, r.status);
  check('越权提示明确', !!(r.json && /仅系统管理员/.test(r.json.error || '')), r.json);
  r = await req('GET', '/api/settings/help', undefined, TA);
  check('越权写入未污染内容', r.json && Object.keys(r.json.content).length === 0, r.json);
  r = await req('PUT', '/api/settings/help', { content: { thanks: '未登录写入' } });
  check('未登录 PUT 401', r.status === 401, r.status);

  section('非法内容校验');
  const bad = [
    ['content 缺失', {}],
    ['content 为数组', { content: [] }],
    ['content 为字符串', { content: 'abc' }],
    ['值不是字符串', { content: { thanks: 123 } }],
    ['key 含非法字符', { content: { 'bad key!': 'x' } }],
    ['单条超长', { content: { thanks: 'x'.repeat(4001) } }],
    ['条目过多', { content: Object.fromEntries(Array.from({ length: 201 }, (_, i) => ['k' + i, 'x'])) }],
    ['总长度超限', { content: Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['k' + i, 'x'.repeat(3500)])) }],
  ];
  for (const [name, body] of bad) {
    const x = await req('PUT', '/api/settings/help', body, TA);
    check(name + ' → 400', x.status === 400, x.status);
  }
  r = await req('GET', '/api/settings/help', undefined, TA);
  check('非法请求后内容仍为空', r.json && Object.keys(r.json.content).length === 0, r.json);

  section('合法保存与持久化');
  const custom = {
    docTitle: '使用说明（自定义）',
    thanks: '特别感谢：测试单位。程序开发：一壶梅子酒',
    chipSource: '本单位整理',
    s2i2sub: '**合并**：保留原有；\n**覆盖**：先清空再写入。',
    xss: '<img src=x onerror="window.__XSS__=1">',
  };
  r = await req('PUT', '/api/settings/help', { content: custom }, TA);
  check('保存 200', r.status === 200, r.status);
  check('返回内容与提交一致', r.json && JSON.stringify(r.json.content) === JSON.stringify(custom), r.json);
  r = await req('GET', '/api/settings/help', undefined, TA);
  check('再次 GET 内容一致（已持久化）', r.json && JSON.stringify(r.json.content) === JSON.stringify(custom), r.json);
  check('含 HTML 的字符串原样存储（由前端转义）', r.json && r.json.content.xss === custom.xss, r.json);
  r = await req('GET', '/api/settings/help', undefined, TU);
  check('其他角色也能读到自定义内容', r.status === 200 && r.json && r.json.content.docTitle === custom.docTitle, r.json);

  section('恢复默认');
  r = await req('PUT', '/api/settings/help', { reset: true }, TA);
  check('系统管理员 reset 200', r.status === 200 && r.json && Object.keys(r.json.content).length === 0, r.json);
  r = await req('GET', '/api/settings/help', undefined, TA);
  check('恢复后内容为空（前端回落到内置默认）', r.json && Object.keys(r.json.content).length === 0, r.json);
  r = await req('PUT', '/api/settings/help', { reset: true }, TU);
  check('单位管理员 reset 仍 403', r.status === 403, r.status);

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
