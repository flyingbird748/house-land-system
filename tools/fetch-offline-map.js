'use strict';
/**
 * 重庆市离线地图数据包下载器（纯 Node 内置模块，无第三方依赖）
 *
 * 用途：把重庆范围内的底图瓦片抓到本机 data/offline/chongqing/tiles/vec/，
 * 断网 / 在线地图不可用时由系统本地渲染，不再依赖任何外网 SDK。
 *
 * 合规说明：
 *  - 底图瓦片只取自国内具备测绘资质的地图服务商（高德公开矢量瓦片，GCJ-02），
 *    区县中心点取自同一服务商公开的行政区划数据，不使用任何境外地图源 / 开源众包地图。
 *  - 瓦片仅落在本机 data/ 目录（已在 .gitignore 中），不随源码、GitHub 仓库
 *    或安装包分发；版权归服务商，仅供本机离线浏览，请勿对外分发或商用。
 *  - 系统本身不内置、不硬编码任何地图 API Key。
 *
 * 覆盖范围（standard / full 档）：
 *  - 全市 z8–12：市域整体底图；
 *  - 主城 z13–14（full 到 z15）、核心城区 z15–16（full 到 z17）；
 *  - **现行 37 个区县政府驻地周边各约 13 km 见方的城区 z13–15**：远郊区县也能
 *    放大到街道级。山区县域面积虽大，按城区矩形补片可在体积可控的前提下覆盖
 *    所有区县，而不是把整市放大到街道级产生几十万片瓦片。
 *  - 区县中心点与行政区边界一并写入 districts.json，随数据包一起导出 / 导入，
 *    供「区域分布」按资产经纬度自动判定所属区县（纯本地、无需外网与密钥）。
 *
 * 用法：
 *   node tools/fetch-offline-map.js                       # standard 档，断点续传
 *   node tools/fetch-offline-map.js --profile light      # 只下全市 z8-12
 *   node tools/fetch-offline-map.js --profile full       # 主城区补到 z17
 *   node tools/fetch-offline-map.js --dry-run            # 只算瓦片数，不下载
 *   node tools/fetch-offline-map.js --out <dir>          # 指定输出目录
 *
 * 进度输出：每行 `PROGRESS {"done":..,"total":..,"failed":..}`，供后端下载任务解析。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');

const ROOT = path.join(__dirname, '..');
const LAYER = 'vec';
const TILE_SIZE = 256;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** 覆盖区域（经纬度，GCJ-02）。CITY 为重庆市域，URBAN 主城区，CORE 核心城区 */
const AREAS = {
  city:  [105.17, 28.10, 110.20, 32.22],
  urban: [106.28, 29.18, 106.98, 29.98],
  core:  [106.42, 29.44, 106.74, 29.76],
};
const REGION = {
  name: '重庆市',
  bbox: AREAS.city,
  center: { lat: 29.5889, lng: 106.5515, zoom: 12 },
};

/**
 * 现行 37 个区县政府驻地（GCJ-02）：25 个区 + 8 个县 + 4 个自治县。
 * 依据重庆市人民政府网 2026-01《行政区划》及渝府发〔2025〕15 号：
 * 2025-11-07 起撤销江北区、渝北区，设立两江新区，旧的 38 区县清单已作废。
 * 中心点取自国内有资质服务商公开行政区划数据的 properties.center，
 * 两江新区取原江北 / 渝北两区中心均值（仅用于瓦片补片与最近邻兜底）。
 * 纬度 30° 处 0.06° 纬度 ≈ 6.7 km、0.069° 经度 ≈ 6.6 km，故矩形约 13 km 见方。
 */
const DISTRICT_HALF_LAT = 0.06;
const DISTRICT_HALF_LNG = 0.069;
const DISTRICTS = [
  ['万州区', 108.380246, 30.807807],
  ['涪陵区', 107.394905, 29.703652],
  ['渝中区', 106.562880, 29.556742],
  ['大渡口区', 106.486130, 29.481002],
  ['两江新区', 106.522848, 29.588402],
  ['沙坪坝区', 106.454200, 29.541224],
  ['九龙坡区', 106.480989, 29.523492],
  ['南岸区', 106.560813, 29.523992],
  ['北碚区', 106.437868, 29.825430],
  ['綦江区', 106.651417, 29.028091],
  ['大足区', 105.715319, 29.700498],
  ['巴南区', 106.519423, 29.381919],
  ['黔江区', 108.782577, 29.527548],
  ['长寿区', 107.074854, 29.833671],
  ['江津区', 106.253156, 29.283387],
  ['合川区', 106.265554, 29.990993],
  ['永川区', 105.894714, 29.348748],
  ['南川区', 107.098153, 29.156646],
  ['璧山区', 106.231126, 29.593581],
  ['铜梁区', 106.054948, 29.839944],
  ['潼南区', 105.841818, 30.189554],
  ['荣昌区', 105.594061, 29.403627],
  ['开州区', 108.413317, 31.167735],
  ['梁平区', 107.800034, 30.672168],
  ['武隆区', 107.756550, 29.323760],
  ['城口县', 108.664900, 31.946293],
  ['丰都县', 107.732480, 29.866424],
  ['垫江县', 107.348692, 30.330012],
  ['忠县', 108.037518, 30.291537],
  ['云阳县', 108.697698, 30.930529],
  ['奉节县', 109.465774, 31.019967],
  ['巫山县', 109.878928, 31.074843],
  ['巫溪县', 109.628912, 31.396600],
  ['石柱土家族自治县', 108.112448, 29.998530],
  ['秀山土家族苗族自治县', 108.996043, 28.444772],
  ['酉阳土家族苗族自治县', 108.767201, 28.839828],
  ['彭水苗族土家族自治县', 108.166551, 29.293856],
];
const DISTRICT_BOXES = DISTRICTS.map(([, lng, lat]) => [
  lng - DISTRICT_HALF_LNG, lat - DISTRICT_HALF_LAT,
  lng + DISTRICT_HALF_LNG, lat + DISTRICT_HALF_LAT,
]);

const district = require('../server/lib/district.js');
const BOUNDARY_URL = 'https://geo.datav.aliyun.com/areas_v3/bound/500000_full.json';
const BOUNDARY_FILE = 'districts.json';

/** 档位：层级 → 区域。级别越高只覆盖越小的区域，避免整市放大到街道级产生几十万片 */
const PROFILES = {
  light: [
    { z: [8, 12], area: 'city' },
  ],
  standard: [
    { z: [8, 12], area: 'city' },
    { z: [13, 14], area: 'urban' },
    { z: [15, 16], area: 'core' },
    { z: [13, 15], area: 'districts' },
  ],
  full: [
    { z: [8, 12], area: 'city' },
    { z: [13, 15], area: 'urban' },
    { z: [16, 17], area: 'core' },
    { z: [13, 15], area: 'districts' },
  ],
};

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  if (i >= 0) {
    if (name === 'dry-run') return true;
    return process.argv[i + 1] || dflt;
  }
  return dflt;
}

const PROFILE = String(arg('profile', 'standard'));
const OUT = path.resolve(String(arg('out', path.join(ROOT, 'data', 'offline', 'chongqing'))));
const CONCURRENCY = Math.max(1, Math.min(16, Number(arg('concurrency', 6)) || 6));
const DRY = !!arg('dry-run', false);
const TILE_DIR = path.join(OUT, 'tiles', LAYER);

/* ------------------------------ 瓦片坐标 ------------------------------ */

function lng2x(lng, z) { return (lng + 180) / 360 * Math.pow(2, z); }
function lat2y(lat, z) {
  const r = Math.max(-85.05112878, Math.min(85.05112878, lat)) * Math.PI / 180;
  return (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * Math.pow(2, z);
}
function rectOf(bbox, z) {
  const n = Math.pow(2, z);
  return [
    Math.max(0, Math.floor(lng2x(bbox[0], z))),
    Math.max(0, Math.floor(lat2y(bbox[3], z))),
    Math.min(n - 1, Math.floor(lng2x(bbox[2], z))),
    Math.min(n - 1, Math.floor(lat2y(bbox[1], z))),
  ];
}

/**
 * 生成待下载瓦片清单。同一层级可能来自多个区域（例如 z13 同时有主城矩形和
 * 37 个区县矩形），必须合并成**一个** level 条目 —— 前端 resolveTile 用
 * levels.find(l => l.z === z) 只认第一条，拆成多条会漏掉远郊的瓦片。
 * 矩形之间允许重叠，jobs 用 key 去重，避免重复下载与重复计数。
 */
function plan() {
  const rules = PROFILES[PROFILE] || PROFILES.standard;
  const byZ = new Map();
  rules.forEach((rule) => {
    for (let z = rule.z[0]; z <= rule.z[1]; z++) {
      const boxes = rule.area === 'districts' ? DISTRICT_BOXES : [AREAS[rule.area]].filter(Boolean);
      if (!boxes.length) continue;
      let lv = byZ.get(z);
      if (!lv) { lv = { z, rects: [], areas: new Set(), keys: new Set() }; byZ.set(z, lv); }
      boxes.forEach((bbox) => {
        const r = rectOf(bbox, z);
        lv.rects.push(r);
        for (let y = r[1]; y <= r[3]; y++) {
          for (let x = r[0]; x <= r[2]; x++) lv.keys.add(x + '/' + y);
        }
      });
      lv.areas.add(rule.area);
    }
  });
  const levels = [];
  const jobs = [];
  Array.from(byZ.keys()).sort((a, b) => a - b).forEach((z) => {
    const lv = byZ.get(z);
    levels.push({ z, area: Array.from(lv.areas).join('+'), rects: lv.rects, count: lv.keys.size });
    lv.keys.forEach((k) => {
      const i = k.indexOf('/');
      jobs.push({ z, x: Number(k.slice(0, i)), y: Number(k.slice(i + 1)) });
    });
  });
  return { levels, jobs };
}

/* ------------------------------ HTTP ------------------------------ */

function fetchOne(job, retry) {
  return new Promise((resolve) => {
    const s = (job.x + job.y) % 4 + 1;
    const url = 'https://webrd0' + s + '.is.autonavi.com/appmaptile?lang=zh_cn&size=1&scale=1&style=8'
      + '&x=' + job.x + '&y=' + job.y + '&z=' + job.z;
    const req = https.get(url, { timeout: 12000, headers: { 'User-Agent': UA, Referer: 'https://www.amap.com/' } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const isPng = buf.length > 100 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
        if (res.statusCode === 200 && isPng) return resolve({ ok: true, buf });
        resolve({ ok: false, msg: 'HTTP ' + res.statusCode + ' / ' + res.headers['content-type'] });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (e) => resolve({ ok: false, msg: e.message }));
  }).then((r) => {
    if (r.ok || retry >= 2) return r;
    return new Promise((res) => setTimeout(res, 300 * (retry + 1)))
      .then(() => fetchOne(job, retry + 1));
  });
}

/** 下载区县边界 GeoJSON（国内有资质服务商公开数据，无需 Key）；失败返回 null */
function fetchBoundaryGeo() {
  return new Promise((resolve) => {
    let settled = false, req;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { try { req.destroy(); } catch (e) { /* 已结束 */ } done(null); }, 25000);
    req = https.get(BOUNDARY_URL, { timeout: 20000, headers: { 'User-Agent': UA } }, (res) => {
      if (res.statusCode !== 200) { res.resume(); return done(null); }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => { size += c.length; if (size <= 32 * 1024 * 1024) chunks.push(c); });
      res.on('end', () => {
        try { done(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch (e) { done(null); }
      });
    });
    req.on('timeout', () => { try { req.destroy(); } catch (e) { /* 已结束 */ } done(null); });
    req.on('error', () => done(null));
  });
}

function tileFile(job) {
  return path.join(TILE_DIR, String(job.z), String(job.x), job.y + '.png');
}
function exists(job) {
  try { return fs.statSync(tileFile(job)).size > 100; } catch (e) { return false; }
}
function save(job, buf) {
  const f = tileFile(job);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, buf);
}

/* ------------------------------ 主流程 ------------------------------ */

async function main() {
  const { levels, jobs } = plan();
  console.log('离线地图数据包：' + REGION.name + ' / ' + PROFILE + ' 档');
  console.log('输出目录：' + OUT);
  console.log('层级：' + levels.map((l) => 'z' + l.z + '(' + l.area + ',' + l.count + '片,' + l.rects.length + '个矩形)').join(' '));
  console.log('瓦片总数：' + jobs.length);
  if (DRY) { console.log('dry-run：未下载'); return; }

  fs.mkdirSync(TILE_DIR, { recursive: true });
  const todo = jobs.filter((j) => !exists(j));
  console.log('待下载：' + todo.length + '（已存在 ' + (jobs.length - todo.length) + '，断点续传）');

  let done = 0, failed = 0, bytesNew = 0;
  const failures = [];
  let cursor = 0;
  const emit = () => console.log('PROGRESS ' + JSON.stringify({ done, total: todo.length, failed, skipped: jobs.length - todo.length }));
  emit();

  async function worker() {
    for (;;) {
      const i = cursor++;
      if (i >= todo.length) return;
      const job = todo[i];
      const r = await fetchOne(job, 0);
      if (r.ok) { save(job, r.buf); bytesNew += r.buf.length; }
      else { failed++; if (failures.length < 30) failures.push('z' + job.z + '/' + job.x + '/' + job.y + ' ' + r.msg); }
      done++;
      if (done % 50 === 0 || done === todo.length) emit();
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, todo.length || 1) }, worker));

  // 统计实际落盘数据（断点续传时也要算上旧文件）；重叠矩形只计一次
  let tiles = 0, bytes = 0;
  const counted = new Set();
  levels.forEach((lv) => {
    lv.rects.forEach(([x0, y0, x1, y1]) => {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const key = lv.z + '/' + x + '/' + y;
          if (counted.has(key)) continue;
          counted.add(key);
          try { const st = fs.statSync(tileFile({ z: lv.z, x, y })); if (st.size > 100) { tiles++; bytes += st.size; } }
          catch (e) { /* 缺失 */ }
        }
      }
    });
  });

  // 行政区边界与瓦片一起下载、一起导出导入；外网不可用时保留中心点版，不影响瓦片
  let boundary = null;
  try { boundary = await fetchBoundaryGeo(); } catch (e) { boundary = null; }
  const bGeo = boundary && boundary.features && boundary.features.length ? boundary : null;
  const bData = bGeo
    ? district.buildFromGeoJSON(bGeo, { source: '高德公开行政区划数据（本机离线保存）' })
    : district.centerOnly({ source: '仅区县政府驻地中心点（边界数据下载失败）' });
  district.save(path.join(OUT, BOUNDARY_FILE), bData);

  const hasDistricts = levels.some((l) => l.area.indexOf('districts') >= 0);
  const manifest = {
    format: 'wb-offline-map/1',
    region: REGION.name,
    regionCode: '500000',
    bbox: REGION.bbox,
    center: REGION.center,
    profile: PROFILE,
    coord: 'GCJ-02',
    projection: 'WebMercator',
    tileSize: TILE_SIZE,
    layer: LAYER,
    source: '高德地图公开矢量瓦片（仅本机离线浏览，版权归服务商所有）',
    notice: '本数据包仅在部署本机使用，不随源码、仓库或安装包分发。',
    generatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
    minZoom: levels[0].z,
    maxZoom: levels[levels.length - 1].z,
    levels,
    districts: hasDistricts ? DISTRICTS.map(([name, lng, lat]) => ({ name, center: [lng, lat] })) : [],
    boundaryFile: BOUNDARY_FILE,
    boundaryCount: bData.districts.length,
    boundaryWithRings: bData.districts.filter((d) => d.rings.length).length,
    tiles,
    bytes,
  };
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  console.log('完成：有效瓦片 ' + tiles + ' 片 / ' + (bytes / 1048576).toFixed(1) + ' MB，失败 ' + failed + ' 片'
    + (hasDistricts ? '，覆盖区县城区 ' + DISTRICTS.length + ' 个' : ''));
  console.log('行政区边界：' + bData.districts.length + ' 个区县，含边界 '
    + bData.districts.filter((d) => d.rings.length).length + ' 个，来源 ' + bData.source);
  if (failures.length) console.log('失败示例：' + failures.join(' | '));
  // 缺片不影响使用（前端按父级瓦片放大显示），但整包为空时必须让调用方知道
  if (!tiles) process.exitCode = 1;
}

main().catch((e) => { console.error('下载失败：' + (e && e.stack || e)); process.exitCode = 1; });
