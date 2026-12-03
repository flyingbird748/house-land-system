'use strict';
/**
 * 行政区归属（按经纬度）回归：纯 Node，无需数据库/浏览器/外网。
 *
 * 覆盖：现行 37 区县口径、旧名归一化、GeoJSON 边界转换、射线法点包含、
 * 包围盒预筛、最近邻兜底、边界文件落盘、看板汇总、离线包导入导出链路。
 *
 * 运行：node tools/district-boundary-test.js
 */
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const district = require(path.join(ROOT, 'server', 'lib', 'district.js'));
const offlinemap = require(path.join(ROOT, 'server', 'lib', 'offlinemap.js'));
const writer = require(path.join(ROOT, 'server', 'lib', 'xlsx-writer.js'));
const xlsx = require(path.join(ROOT, 'server', 'lib', 'xlsx.js'));

let pass = 0, fail = 0;
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function step(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + e.message); }
}

const rect = (x0, y0, x1, y1) => [[[x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0]]];
const GEO = {
  type: 'FeatureCollection',
  features: [
    { properties: { name: '江北区', center: [106.532844, 29.575352] }, geometry: { type: 'MultiPolygon', coordinates: [rect(106.50, 29.55, 106.54, 29.59)] } },
    { properties: { name: '渝北区', center: [106.512851, 29.601451] }, geometry: { type: 'MultiPolygon', coordinates: [rect(106.50, 29.60, 106.54, 29.64)] } },
    { properties: { name: '万州区', center: [108.380246, 30.807807] }, geometry: { type: 'MultiPolygon', coordinates: [rect(108.30, 30.75, 108.45, 30.85)] } },
    { properties: { name: '重庆市', center: [106.5, 29.5] }, geometry: { type: 'MultiPolygon', coordinates: [rect(105, 28, 111, 33)] } },
  ],
};

const TMP = path.join(os.tmpdir(), 'wb_district_boundary_test.json');

console.log('行政区归属（按经纬度 / 37 区县最新口径）回归\n');

step('现行名录：37 个区县，无江北区/渝北区，含两江新区', () => {
  const names = district.DISTRICTS.map((d) => d[0]);
  ok(names.length === 37, '应为 37 个，实际 ' + names.length);
  ok(!names.includes('江北区') && !names.includes('渝北区'), '仍含已撤销的江北/渝北');
  ok(names.includes('两江新区'), '缺少新设两江新区');
  ok(new Set(names).size === 37, '存在重名');
  ok(district.LIST_AS_OF === '2026-01', '区划口径日期不对');
});

step('现行名录与官方 25 区 + 8 县 + 4 自治县一致', () => {
  const names = district.DISTRICTS.map((d) => d[0]);
  const qu = names.filter((n) => n.endsWith('区')).length;
  const xian = names.filter((n) => n.endsWith('县') && !n.includes('自治县')).length;
  const zizhi = names.filter((n) => n.includes('自治县')).length;
  ok(qu === 25, '区应为 25，实际 ' + qu);
  ok(xian === 8, '县应为 8，实际 ' + xian);
  ok(zizhi === 4, '自治县应为 4，实际 ' + zizhi);
});

step('旧口径归一化：江北区/渝北区 → 两江新区，去掉「重庆市」前缀', () => {
  ok(district.normalizeName('江北区') === '两江新区', '江北区未映射');
  ok(district.normalizeName('渝北区') === '两江新区', '渝北区未映射');
  ok(district.normalizeName('重庆市巴南区') === '巴南区', '地址前缀未剥离');
  ok(district.normalizeName('重庆市') === '', '市名不应作为区县');
});

step('GeoJSON 转换：旧江北+渝北边界合并到两江新区，市级要素被忽略', () => {
  const j = district.buildFromGeoJSON(GEO);
  ok(j.format === district.FORMAT, '格式标识不对');
  ok(j.districts.length === 37, '输出应为 37 个区县');
  const lj = j.districts.find((d) => d.name === '两江新区');
  ok(lj && lj.rings.length === 2, '两江新区应含原江北+渝北两段边界，实际 ' + (lj && lj.rings.length));
  ok(lj && Array.isArray(lj.bbox) && lj.bbox.length === 4, '缺少包围盒');
  const wz = j.districts.find((d) => d.name === '万州区');
  ok(wz && wz.rings.length === 1, '万州区边界丢失');
  const cq = j.districts.find((d) => d.name === '重庆市');
  ok(!cq, '市级要素不应进入区县清单');
});

step('射线法点包含：命中 / 不命中 / 第二个多边形', () => {
  const j = district.buildFromGeoJSON(GEO);
  ok(district.resolve(106.52, 29.57, j.districts).name === '两江新区', '原江北区内应判两江新区');
  ok(district.resolve(106.52, 29.62, j.districts).name === '两江新区', '原渝北区内应判两江新区');
  ok(district.resolve(108.38, 30.80, j.districts).name === '万州区', '万州区未命中');
  const miss = district.resolve(106.60, 29.40, j.districts);
  ok(miss.source === 'nearest', '边界外应走最近邻兜底，实际 ' + miss.source);
});

step('包围盒预筛：市域外的坐标直接判无效，不产生异常', () => {
  ok(district.validCoord(106.5, 29.5), '重庆坐标应有效');
  ok(!district.validCoord(0, 0), '0,0 应无效');
  ok(!district.validCoord(NaN, 29.5), 'NaN 应无效');
  ok(district.resolve(0, 0, []).source === 'invalid', '无效坐标应返回 invalid');
});

step('无边界文件时只用中心点，最近邻兜底仍给出区县名', () => {
  const c = district.centerOnly();
  ok(c.districts.length === 37, '中心点版应为 37 个');
  ok(c.districts.every((d) => d.rings.length === 0), '中心点版不应有边界');
  const hit = district.resolve(108.38, 30.80, c.districts);
  ok(hit.name === '万州区' && hit.source === 'nearest', '最近邻应命中万州区，实际 ' + JSON.stringify(hit));
});

step('边界文件落盘 / 读取 / 清缓存', () => {
  const j = district.buildFromGeoJSON(GEO);
  district.save(TMP, j);
  const back = district.load(TMP);
  ok(back && back.districts.length === 37, '回读失败');
  const st = district.status(TMP);
  ok(st.available && st.count === 37 && st.withBoundary === 2, '状态统计不对：' + JSON.stringify(st));
  district.clearCache();
  ok(district.load(TMP).districts.length === 37, '清缓存后应能重新读取');
  fs.unlinkSync(TMP);
});

step('看板汇总：按坐标分组，地址仅作坐标无效时的兜底', () => {
  const j = district.buildFromGeoJSON(GEO);
  district.save(TMP, j);
  const rows = [
    { lng: 106.52, lat: 29.57, area: 100 },
    { lng: 106.52, lat: 29.62, area: 200 },
    { lng: 108.38, lat: 30.80, area: 300 },
    { lng: null, lat: null, area: 50, location: '重庆市巴南区某某路' },
    { lng: null, lat: null, area: 10, location: '重庆市某某路' },
  ];
  const out = district.summarize(rows, (r) => r.location, TMP);
  const find = (n) => out.find((x) => x.name === n);
  ok(find('两江新区').count === 2, '两江新区应有 2 处');
  ok(find('两江新区').area === 300, '两江新区面积应为 300');
  ok(find('万州区').count === 1 && find('万州区').area === 300, '万州区统计不对');
  ok(find('巴南区').count === 1, '地址兜底未生效');
  ok(find('未识别').count === 1, '纯「重庆市」地址应归未识别');
  district.clearCache();
  fs.unlinkSync(TMP);
});

step('旧地址正则结果不再成为主口径（server.js 已改）', () => {
  const srv = fs.readFileSync(path.join(ROOT, 'server', 'server.js'), 'utf8');
  ok(srv.includes('const district = require(\'./lib/district.js\');'), 'server.js 未引入 district 模块');
  ok(srv.includes('district.summarize(drows, (r) => districtOf(r))'), '看板未改用经纬度判定');
  ok(!srv.includes('const districtMap = new Map();'), '仍残留地址正则分组');
  const repo = fs.readFileSync(path.join(ROOT, 'server', 'lib', 'repo.js'), 'utf8');
  ok(/area[^\n]{0,40}lng[^\n]{0,40}lat[^\n]{0,40}FROM/.test(repo), 'districtRows 未取经纬度');
});

step('离线包：下载器 37 区县、边界文件随包导出导入', () => {
  const dl = fs.readFileSync(path.join(ROOT, 'tools', 'fetch-offline-map.js'), 'utf8');
  ok(dl.includes("['两江新区', 106.522848, 29.588402]"), '下载器未更新两江新区');
  ok(!/\['江北区',|\['渝北区',/.test(dl), '下载器仍含旧区县');
  ok(dl.includes('district.save(path.join(OUT, BOUNDARY_FILE), bData)'), '下载器未写边界文件');
  ok(dl.includes('boundaryWithRings'), 'manifest 未记录边界信息');
  const om = fs.readFileSync(path.join(ROOT, 'server', 'lib', 'offlinemap.js'), 'utf8');
  ok(om.includes("const BOUNDARY_FILE = 'districts.json';"), '离线包模块未定义边界文件名');
  ok(om.includes('entries.push({ name: BOUNDARY_FILE, data: b })'), '导出未包含边界文件');
  ok(om.includes('files.get(BOUNDARY_FILE)'), '导入未处理边界文件');
  ok(om.includes('bd.format !== district.FORMAT'), '导入未校验边界文件版本');
  ok(om.includes('boundary: district.status()'), '状态未暴露边界信息');
  ok(om.includes('district.clearCache()'), '清缓存未同步边界');
});

step('zip 读写：边界文件条目可被原生解析', () => {
  const j = district.buildFromGeoJSON(GEO);
  const buf = writer.buildZip([
    { name: 'manifest.json', data: Buffer.from(JSON.stringify({ format: 'wb-offline-map/1', levels: [] })) },
    { name: 'districts.json', data: Buffer.from(JSON.stringify(j)) },
  ]);
  const files = xlsx.readZip(buf);
  ok(files.has('districts.json'), 'zip 中缺 districts.json');
  const back = JSON.parse(xlsx.readEntry(buf, files.get('districts.json')).toString('utf8'));
  ok(back.format === district.FORMAT && back.districts.length === 37, 'zip 内边界文件内容不对');
});

step('设置页与看板文案口径一致（37 区县）', () => {
  const st = fs.readFileSync(path.join(ROOT, 'web', 'src', '11-settings.js'), 'utf8');
  ok(!st.includes('38 个区县'), '设置页仍写 38 个区县');
  ok(st.includes('37 个区县城区'), '设置页未更新 37 个区县');
  ok(st.includes('行政区边界'), '设置页未显示边界状态');
  const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
  ok(html.includes('37 个区县城区'), '前端产物未重建或仍是旧文案');
});

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
if (fail) process.exit(2);
