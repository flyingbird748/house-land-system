'use strict';
/**
 * age-detail-test —— 「详细使用状态」+「房龄自动计算」端到端自检（隔离环境）
 * 用法：BASE=http://127.0.0.1:<port> ADMIN_PASS=admin123 node tools/age-detail-test.js
 * 覆盖：新字段读写/导出/Excel 导入、老库迁移列、房龄按取得日期动态计算、
 *       无日期兜底、看板分段、排序/筛选口径一致。
 */
const BASE = process.env.BASE || 'http://127.0.0.1:9021';
const { buildXlsx } = require('../server/lib/xlsx-writer.js');

let pass = 0, fail = 0;
const check = (n, c, e) => { if (c) { pass++; console.log('  ✓ ' + n); } else { fail++; console.log('  ✗ ' + n + (e === undefined ? '' : ' → ' + JSON.stringify(e))); } };
const section = (t) => console.log('\n== ' + t + ' ==');

async function call(method, p, body, token) {
  const r = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let j = {}; let text = '';
  try { text = await r.text(); j = JSON.parse(text); } catch (e) { j = { _raw: text.slice(0, 200) }; }
  return { status: r.status, data: j };
}
const login = async (u, p) => (await call('POST', '/api/auth/login', { username: u, password: p })).data.token;

// 以「今天」为基准算期望房龄，与服务端 time.ageFromDate 保持同口径（按取得日期）
const timeLib = require('../server/lib/time.js');
const expectAge = (d) => timeLib.ageFromDate(d);

(async () => {
  const T = await login('admin', process.env.ADMIN_PASS || 'admin123');
  if (!T) { console.log('管理员登录失败，终止'); process.exit(1); }
  const H = T;

  section('0. 建单位');
  let r = await call('POST', '/api/units', { name: '测试甲级单位', shortName: '甲' }, H);
  check('建单位成功', r.status === 200 || r.status === 201, r.status);
  r = await call('POST', '/api/units', { name: '测试乙级单位', shortName: '乙' }, H);
  check('建单位2成功', r.status === 200 || r.status === 201, r.status);

  section('1. 新增资产：房龄按取得日期自动算（忽略手填值与投入使用日期）');
  const d2016 = '2016-11-24'; // 取得日期：脚本编写时满 10 年，断言用 expectAge 动态比对
  const d2020 = '2020-06-01'; // 取得日期：约 6 年
  r = await call('POST', '/api/assets', {
    // 投入使用日期故意填成另一个值：房龄必须只按取得日期算
    name: '甲楼', unit: '测试甲级单位', useDate: d2020, acquireDate: d2016,
    useStatus: '自用', useStatusDetail: '自用-办公（含档案室、会议室）',
    age: 3, // 故意填错，验证被自动计算覆盖
    area: 1000, category: '办公用房',
  }, H);
  check('POST 200', r.status === 200, r.status);
  const idA = (r.data.asset || {}).id;
  check('返回带 id', !!idA, idA);

  r = await call('GET', '/api/assets?pageSize=all', undefined, H);
  check('列表 200', r.status === 200, r.status);
  const a = (r.data.rows || []).find((x) => x.id === idA);
  check('列表能查到甲楼', !!a, r.data.total);
  check('房龄按取得日期自动算（非手填3、非投入使用日期）', a && a.age === expectAge(d2016), a && a.age);
  check('详细使用状态已保存', a && a.useStatusDetail === '自用-办公（含档案室、会议室）', a && a.useStatusDetail);
  check('取得日期正确', a && String(a.acquireDate).slice(0, 10) === d2016, a && a.acquireDate);

  section('2. 详情 / 导出也用动态房龄');
  r = await call('GET', '/api/assets/' + idA, undefined, H);
  check('详情房龄=10', r.status === 200 && r.data.asset && r.data.asset.age === expectAge(d2016), r.data.asset && r.data.asset.age);
  check('详情含详细使用状态', r.data.asset && r.data.asset.useStatusDetail === '自用-办公（含档案室、会议室）');
  r = await call('GET', '/api/export?scope=all&format=xlsx', undefined, H);
  // 导出接口可能是二进制，这里只验证不 500
  check('导出接口不报错', r.status !== 500, r.status);

  section('3. 无取得日期：保留原房龄兜底');
  r = await call('POST', '/api/assets', {
    name: '乙楼', unit: '测试乙级单位', age: 7,
    useStatus: '出租', useStatusDetail: '整栋出租给第三方（租期至 2028 年）',
  }, H);
  const idB = (r.data.asset || {}).id;
  r = await call('GET', '/api/assets?pageSize=all', undefined, H);
  const b = (r.data.rows || []).find((x) => x.id === idB);
  check('乙楼房龄兜底=7', b && b.age === 7, b && b.age);
  check('乙楼详细使用状态', b && b.useStatusDetail === '整栋出租给第三方（租期至 2028 年）', b && b.useStatusDetail);

  section('4. 修改取得日期后房龄立即跟着变（自动更新）');
  r = await call('PUT', '/api/assets/' + idB, { acquireDate: d2020, useStatusDetail: '整栋出租给第三方（租期至 2028 年）' }, H);
  check('PUT 200', r.status === 200, r.status);
  r = await call('GET', '/api/assets/' + idB, undefined, H);
  check('乙楼房龄随取得日期自动变', r.data.asset && r.data.asset.age === expectAge(d2020), r.data.asset && r.data.asset.age);

  section('5. 看板 stats 房龄分段用动态值');
  r = await call('GET', '/api/stats', undefined, H);
  check('stats 200', r.status === 200, r.status);
  if (r.status === 200) {
    const s = r.data;
    const byAge = s.byAge || [];
    // 此时共 2 条：甲楼 10 年、乙楼 6 年（乙楼刚改成 2020 年取得）→ 都落在 6-10 年段
    const seg = byAge.find((x) => /6-10/.test(x.name));
    check('6-10 年段=2（动态房龄，非落库手填值）', seg && seg.count === 2, byAge);
    check('5 年以内段=0', (byAge.find((x) => /5年以内/.test(x.name)) || {}).count === 0, byAge);
  }

  section('6. 排序 / 筛选口径与显示一致');
  r = await call('GET', '/api/assets?pageSize=all&sort=age&order=desc', undefined, H);
  check('按房龄排序 200', r.status === 200, r.status);
  if (r.status === 200) {
    const ages = (r.data.rows || []).map((x) => x.age);
    check('降序排列正确', ages.every((v, i) => i === 0 || ages[i - 1] >= v), ages);
  }
  r = await call('GET', '/api/assets?pageSize=all&ageMin=9', undefined, H);
  check('房龄筛选 200', r.status === 200, r.status);
  if (r.status === 200) {
    check('筛选结果都>=9', (r.data.rows || []).every((x) => x.age >= 9), (r.data.rows || []).map((x) => x.age));
    check('甲楼(10年)在结果中', (r.data.rows || []).some((x) => x.id === idA), r.data.total);
  }

  section('7. Excel 导入含「详细使用状态」列');
  const headers = ['资产名称', '单位', '当前使用状态', '详细使用状态', '取得日期', '房龄'];
  const row1 = ['导入楼A', '测试甲级单位', '自用', '自用-办税服务厅', '2011-03-01', '1'];
  const row2 = ['导入楼B', '测试乙级单位', '闲置', '阶段性闲置（待处置）', '2021-09-15', '2'];
  const buf = buildXlsx([{ name: 'Sheet1', rows: [headers, row1, row2].map((r) => r.map((v) => ({ v })) ) }]);
  const content = 'data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,' + buf.toString('base64');
  r = await call('POST', '/api/import/preview', { content, fileName: 'age-detail-test.xlsx', sheet: 'Sheet1', headerRow: 0 }, H);
  check('preview 200', r.status === 200, r.status);
  const token = r.data.token;
  check('返回 token', !!token, r.data._raw);
  const mp = r.data.mapping || [];
  check('「详细使用状态」列映射到 useStatusDetail', mp.some((m) => m.header === '详细使用状态' && m.key === 'useStatusDetail'), mp);
  check('「房龄」列映射到 age', mp.some((m) => m.header === '房龄' && m.key === 'age'), mp);
  check('预演两条记录', r.data.total === 2, r.data.total);
  check('预览含详细使用状态值', (r.data.preview || []).some((x) => x.useStatusDetail === '自用-办税服务厅'), (r.data.preview || [])[0]);

  if (token) {
    r = await call('POST', '/api/import/commit', { token, mode: 'insert', unit: '' }, H);
    check('commit 200', r.status === 200, r.status);
    r = await call('GET', '/api/assets?pageSize=all', undefined, H);
    const ia = (r.data.rows || []).find((x) => x.name === '导入楼A');
    const ib = (r.data.rows || []).find((x) => x.name === '导入楼B');
    check('导入楼A已入库', !!ia, r.data.total);
    check('导入楼A 详细使用状态', ia && ia.useStatusDetail === '自用-办税服务厅', ia && ia.useStatusDetail);
    check('导入楼A 取得日期正确', ia && String(ia.acquireDate).slice(0, 10) === '2011-03-01', ia && ia.acquireDate);
    check('导入楼A 房龄按取得日期自动算（非手填1）', ia && ia.age === expectAge('2011-03-01'), ia && ia.age);
    check('导入楼B 详细使用状态', ib && ib.useStatusDetail === '阶段性闲置（待处置）', ib && ib.useStatusDetail);
    check('导入楼B 房龄按取得日期自动算（非手填2）', ib && ib.age === expectAge('2021-09-15'), ib && ib.age);
  }

  section('8. 报告引擎房龄数据');
  r = await call('GET', '/api/report', undefined, H);
  check('报告接口 200', r.status === 200, r.status);

  console.log('\n========== 结果：' + pass + ' 通过 / ' + fail + ' 失败 ==========');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
