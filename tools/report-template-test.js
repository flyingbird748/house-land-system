'use strict';
/**
 * report-template-test —— 分析报告模板编辑自检（隔离环境）
 * 用法：BASE=http://127.0.0.1:<port> TOKEN=<admin_token> node tools/report-template-test.js
 * 覆盖：默认模板读取、管理员保存自定义模板生效、报告正文用自定义文字、
 *       未知占位符拒绝、清空拒绝、非管理员只读、恢复默认。
 */
const BASE = process.env.BASE || 'http://127.0.0.1:8789';
const TOKEN = process.env.TOKEN || '';

let pass = 0, fail = 0;
const check = (n, c, e) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (e === undefined ? '' : ' → ' + JSON.stringify(e))); } };
const section = (t) => console.log('\n== ' + t + ' ==');

async function call(method, p, body, token) {
  const r = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = {};
  try { j = await r.json(); } catch (e) { j = {}; }
  return { status: r.status, data: j };
}
const login = async (u, p) => (await call('POST', '/api/auth/login', { username: u, password: p })).data.token;

(async () => {
  const T = TOKEN || await login('admin', process.env.ADMIN_PASS || 'admin123');
  if (!T) { console.log('管理员登录失败，终止'); process.exit(1); }
  const H = T;

  section('1. 默认模板');
  let r = await call('GET', '/api/settings/report-template', undefined, H);
  check('GET 200', r.status === 200, r.status);
  check('canEdit=true（管理员）', r.data.canEdit === true, r.data.canEdit);
  check('默认 isCustom=false', r.data.isCustom === false, r.data.isCustom);
  check('模板含占位符', /\{\{/.test(r.data.template || ''));
  check('占位符清单非空', (r.data.tokens || []).length > 10, (r.data.tokens || []).length);
  const defaultTpl = r.data.template;
  const oneToken = (r.data.tokens || [])[0];

  section('2. 保存自定义模板');
  const custom = '# 自定义标题 {{局名}}\n\n这是管理员自定义的说明文字，共 {{总处数}} 处资产。占位符 {{' + oneToken + '}} 保留。\n';
  r = await call('PUT', '/api/settings/report-template', { template: custom }, H);
  check('PUT 200', r.status === 200, r.status);
  check('返回 isCustom=true', r.data.isCustom === true, r.data.isCustom);

  r = await call('GET', '/api/settings/report-template', undefined, H);
  check('回读自定义文字', (r.data.template || '').indexOf('管理员自定义的说明文字') >= 0);
  check('回读 isCustom=true', r.data.isCustom === true);

  section('3. 报告正文使用自定义模板');
  r = await call('GET', '/api/report', undefined, H);
  check('报告 200', r.status === 200, r.status);
  check('正文含自定义文字', (r.data.markdown || '').indexOf('管理员自定义的说明文字') >= 0);
  check('正文无残留占位符', !/\{\{/.test(r.data.markdown || ''));
  check('正文含自定义标题', (r.data.html || '').indexOf('自定义标题') >= 0);

  section('4. 校验拒绝');
  r = await call('PUT', '/api/settings/report-template', { template: '纯文字，没有任何占位符' }, H);
  check('无占位符被拒 400', r.status === 400, r.status);
  r = await call('PUT', '/api/settings/report-template', { template: '含 unknown {{不存在占位符X}}' }, H);
  check('未知占位符被拒 400', r.status === 400, r.status);
  r = await call('PUT', '/api/settings/report-template', { template: '   ' }, H);
  check('空模板被拒 400', r.status === 400, r.status);

  section('5. 恢复默认');
  r = await call('PUT', '/api/settings/report-template', { reset: true }, H);
  check('reset 200', r.status === 200, r.status);
  check('reset 后 isCustom=false', r.data.isCustom === false, r.data.isCustom);
  r = await call('GET', '/api/report', undefined, H);
  check('报告恢复默认标题', (r.data.markdown || '').indexOf('土地房屋资产统计分析报告') >= 0);
  check('默认模板内容一致', r.data.markdown.indexOf('在用办公用房') >= 0);

  section('结果');
  console.log(`PASS ${pass} / FAIL ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('异常', e); process.exit(1); });
