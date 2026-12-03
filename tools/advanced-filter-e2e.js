'use strict';
/* 自定义筛选端到端测试：真实服务 + 临时库，验证 af 参数筛选、AND/OR、注入防护 */
const http = require('http');
const BASE = process.env.BASE || 'http://127.0.0.1:9025';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';
let TOKEN = '';
let pass = 0, fail = 0;

function call(method, path, body, token) {
  return new Promise((resolve, reject) => {
    const d = body === undefined ? null : JSON.stringify(body);
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (d) headers['Content-Length'] = Buffer.byteLength(d);
    const u = new URL(path, BASE);
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, (s) => {
      let b = ''; s.on('data', (c) => b += c);
      s.on('end', () => { try { resolve({ status: s.statusCode, data: JSON.parse(b) }); } catch (e) { resolve({ status: s.statusCode, data: b }); } });
    });
    r.on('error', reject);
    if (d) r.write(d);
    r.end();
  });
}
function check(name, ok, extra) {
  console.log((ok ? 'PASS' : 'FAIL'), name, extra !== undefined ? '| ' + JSON.stringify(extra) : '');
  ok ? pass++ : fail++;
}
const enc = (obj) => encodeURIComponent(JSON.stringify(obj));

(async () => {
  let r = await call('POST', '/api/auth/login', { username: 'admin', password: ADMIN_PASS });
  TOKEN = r.data && r.data.token;
  check('登录', !!TOKEN, r.status);
  if (!TOKEN) process.exit(1);

  // 造数据：8 条，覆盖分类/状态/面积/房龄（用 useDate 与 age 兜底）
  const seed = [
    { name: '甲办公楼', category: '办公用房', useStatus: '自用', area: 500, useDate: '2016-01-01' },
    { name: '乙商铺', category: '其他用房', useStatus: '出租', area: 120, useDate: '2020-01-01' },
    { name: '丙仓库', category: '其他用房', useStatus: '出借', area: 80, useDate: '2010-01-01' },
    { name: '丁地块', category: '土地', useStatus: '闲置', area: 2000, useDate: '2018-01-01' },
    { name: '戊住宅', category: '住宅', useStatus: '自用', area: 300, useDate: '2022-01-01' },
    { name: '已车库', category: '车库', useStatus: '出租', area: 60, useDate: '2015-01-01' },
    { name: '庚办公', category: '办公用房', useStatus: '出租', area: 900, useDate: '2008-01-01' },
    { name: '辛备注楼', category: '办公用房', useStatus: '自用', area: 100, useDate: '2019-01-01' },
  ];
  for (const a of seed) {
    r = await call('POST', '/api/assets', a, TOKEN);
    if (r.status !== 200 && r.status !== 201) check('建资产 ' + a.name, false, r.status + ' ' + JSON.stringify(r.data).slice(0, 100));
  }
  r = await call('GET', '/api/assets?pageSize=100', undefined, TOKEN);
  check('数据就绪', r.data && r.data.total === 8, r.data && r.data.total);

  const GET = (af, extra) => call('GET', '/api/assets?pageSize=100&af=' + enc(af) + (extra || ''), undefined, TOKEN);
  const names = (resp) => (resp.data.rows || []).map((x) => x.name).sort();

  // eq
  r = await GET({ rules: [{ field: 'category', op: 'eq', value: '办公用房' }] });
  check('eq 分类=办公用房 数量=3', r.status === 200 && r.data.total === 3
    && names(r).join(',') === '庚办公,甲办公楼,辛备注楼', names(r));

  // contains
  r = await GET({ rules: [{ field: 'name', op: 'contains', value: '办公' }] });
  check('contains 名称含办公=2', r.data.total === 2, names(r));

  // 数值 gt
  r = await GET({ rules: [{ field: 'area', op: 'gt', value: 400 }] });
  check('面积>400 = 3', r.data.total === 3, names(r));

  // AND 组合：办公用房 且 出租
  r = await GET({ rules: [
    { field: 'category', op: 'eq', value: '办公用房' },
    { field: 'useStatus', op: 'eq', value: '出租', join: 'AND' },
  ] });
  check('AND 办公用房且出租=1(庚办公)', r.data.total === 1 && names(r)[0] === '庚办公', names(r));

  // OR 组合：土地 或 车库
  r = await GET({ rules: [
    { field: 'category', op: 'eq', value: '土地' },
    { field: 'category', op: 'eq', value: '车库', join: 'OR' },
  ] });
  check('OR 土地或车库=2', r.data.total === 2 && names(r).join(',') === '丁地块,已车库', names(r));

  // 房龄 age >= 10（2016 及以前，用 AGE_EXPR；今年2026）
  r = await GET({ rules: [{ field: 'age', op: 'gte', value: 10 }] });
  check('房龄>=10 = 4(甲丙己庚)', r.data.total === 4, names(r));

  // isempty / notempty
  r = await GET({ rules: [{ field: 'remark', op: 'isempty' }] });
  check('备注为空=8', r.data.total === 8, r.data.total);
  r = await GET({ rules: [{ field: 'remark', op: 'notempty' }] });
  check('备注非空=0', r.data.total === 0, r.data.total);

  // 注入防护：伪造字段/op 应被忽略 → 返回全部 8 条
  r = await GET({ rules: [{ field: 'name; DROP TABLE assets--', op: 'eq', value: 'x' }] });
  check('注入字段被忽略(返回8)', r.status === 200 && r.data.total === 8, r.data.total);
  r = await GET({ rules: [{ field: 'name', op: 'eq); DROP TABLE assets;--', value: 'x' }] });
  check('注入运算符被忽略(返回8)', r.status === 200 && r.data.total === 8, r.data.total);
  r = await GET({ rules: [{ field: 'name', op: 'eq', value: "' OR '1'='1" }] });
  check('注入值被参数化(返回0)', r.status === 200 && r.data.total === 0, r.data.total);

  // ids 与列表一致
  r = await GET({ rules: [{ field: 'category', op: 'eq', value: '办公用房' }] });
  const listIds = (r.data.rows || []).map((x) => x.id).sort().join(',');
  const afStr = enc({ rules: [{ field: 'category', op: 'eq', value: '办公用房' }] });
  const r2 = await call('GET', '/api/assets/ids?af=' + afStr, undefined, TOKEN);
  check('ids 与列表一致', r2.status === 200 && (r2.data.ids || []).sort().join(',') === listIds, r2.data.ids && r2.data.ids.length);

  // 表结构完好（注入没破坏库）
  r = await call('GET', '/api/assets?pageSize=1', undefined, TOKEN);
  check('注入后表完好', r.status === 200 && r.data.total === 8, r.data.total);

  console.log('=== 合计 ' + pass + ' PASS / ' + fail + ' FAIL ===');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('ERR', e); process.exit(1); });
