'use strict';
/**
 * district —— 按经纬度判定资产所属行政区划（区县级），数据完全本地化。
 *
 * 口径依据：重庆市人民政府网 2026-01-25《行政区划》——重庆市辖 37 个区县（自治县），
 * 即 25 个区 + 8 个县 + 4 个自治县。2025-11-07 国务院批准撤销江北区、渝北区、
 * 设立两江新区（渝府发〔2025〕15 号），旧的「38 个区县」清单已作废。
 *
 * 边界文件：data/offline/chongqing/districts.json，与离线底图瓦片同目录，
 * 由 tools/fetch-offline-map.js 下载时一并生成，随离线包 exportZip/importZip 一起迁移。
 * 文件不进仓库、不预置安装包、不内置任何 API Key；来源为国内具备测绘资质的
 * 地图服务商公开行政区划数据，坐标系 GCJ-02，与资产经纬度一致。
 *
 * 公开数据源尚未提供「两江新区」正式边界时，按官方新区划把旧「江北区 + 渝北区」
 * 两段边界合并归一化到「两江新区」；个别划转镇街（原渝北 5 镇 ↔ 北碚 5 街道镇）
 * 存在少量几何偏差，待数据源更新后替换 districts.json 即可，无需改代码。
 *
 * 本模块零第三方依赖、不连数据库，下载器与服务端可共用。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DEFAULT_FILE = path.join(ROOT, 'data', 'offline', 'chongqing', 'districts.json');
const FORMAT = 'wb-districts/1';
const LIST_AS_OF = '2026-01';
const CITY = '重庆市';

/** 现行 37 个区县（自治县）：25 区 + 8 县 + 4 自治县，中心点 GCJ-02 */
const DISTRICTS = [
  ['万州区', 108.380246, 30.807807],
  ['涪陵区', 107.394905, 29.703652],
  ['渝中区', 106.562880, 29.556742],
  ['大渡口区', 106.486130, 29.481002],
  // 2025-11 新设，中心点取原江北区 / 渝北区政府驻地均值（仅用于瓦片补片与最近邻兜底）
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

/** 旧口径 / 地址里的常见写法 → 现行区县名 */
const ALIASES = {
  江北区: '两江新区',
  渝北区: '两江新区',
  两江新区: '两江新区',
};

function normalizeName(name) {
  let s = String(name || '').trim();
  if (!s) return '';
  // 长地址取最后一段行政区名，避免「重庆市巴南区某某路」被判成「重庆市」
  const hits = s.match(/[\u4e00-\u9fa5]{2,8}?(?:自治县|自治旗|[区县市])/g);
  if (hits && hits.length > 1) s = hits[hits.length - 1];
  s = s.replace(/^重庆市/, '').trim();
  if (ALIASES[s]) return ALIASES[s];
  return s;
}

function validCoord(lng, lat) {
  return Number.isFinite(lng) && Number.isFinite(lat)
    && lng >= 105 && lng <= 111 && lat >= 28 && lat <= 33;
}

function bboxOfRings(rings) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  rings.forEach((ring) => ring.forEach((p) => {
    if (p.lng < x0) x0 = p.lng;
    if (p.lng > x1) x1 = p.lng;
    if (p.lat < y0) y0 = p.lat;
    if (p.lat > y1) y1 = p.lat;
  }));
  return [x0, y0, x1, y1];
}

function pointInRing(lng, lat, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const a = ring[i], b = ring[j];
    if ((a.lat > lat) !== (b.lat > lat)
      && lng < ((b.lng - a.lng) * (lat - a.lat)) / (b.lat - a.lat) + a.lng) inside = !inside;
  }
  return inside;
}

/** 最近中心点兜底（小范围用带纬度权重的平面距离即可） */
function nearest(lng, lat, list) {
  let best = '', dist = Infinity;
  list.forEach((it) => {
    const c = it.center || [];
    const dx = (Number(c[0]) - lng) * 0.866;
    const dy = Number(c[1]) - lat;
    const d = dx * dx + dy * dy;
    if (Number.isFinite(d) && d < dist) { dist = d; best = it.name; }
  });
  return best;
}

/** 判定单个坐标：先包围盒预筛，再射线法点包含，最后最近中心点兜底 */
function resolve(lng, lat, list) {
  if (!validCoord(lng, lat)) return { name: '', source: 'invalid' };
  const items = list || [];
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const bb = it.bbox;
    if (bb && (lng < bb[0] || lng > bb[2] || lat < bb[1] || lat > bb[3])) continue;
    if (!it.rings || !it.rings.length) continue;
    for (let k = 0; k < it.rings.length; k++) {
      if (pointInRing(lng, lat, it.rings[k])) return { name: it.name, source: 'boundary' };
    }
  }
  const n = nearest(lng, lat, items);
  return n ? { name: n, source: 'nearest' } : { name: '', source: 'unknown' };
}

/** 把公开 GeoJSON（区县级 MultiPolygon/Polygon）转成边界文件结构 */
function buildFromGeoJSON(geo, opts) {
  const o = opts || {};
  const byName = new Map();
  ((geo && geo.features) || []).forEach((f) => {
    const p = f && f.properties ? f.properties : {};
    const name = normalizeName(p.name);
    if (!name || name === CITY) return;
    const g = f.geometry || {};
    const polys = g.type === 'MultiPolygon' ? (g.coordinates || [])
      : g.type === 'Polygon' ? [g.coordinates || []] : [];
    const rings = [];
    polys.forEach((poly) => (poly || []).forEach((ring) => {
      const pts = (ring || []).map((pt) => ({ lng: Number(pt[0]), lat: Number(pt[1]) }))
        .filter((pt) => Number.isFinite(pt.lng) && Number.isFinite(pt.lat));
      if (pts.length >= 3) rings.push(pts);
    }));
    if (!byName.has(name)) byName.set(name, { name, rings: [], center: p.center || null });
    const rec = byName.get(name);
    rec.rings = rec.rings.concat(rings);
    if (!rec.center && p.center) rec.center = p.center;
  });
  const districts = DISTRICTS.map(([name, lng, lat]) => {
    const rec = byName.get(name) || {};
    const rings = rec.rings || [];
    return {
      name,
      center: rec.center || [lng, lat],
      rings,
      bbox: rings.length ? bboxOfRings(rings) : null,
    };
  });
  return {
    format: FORMAT,
    region: CITY,
    regionCode: '500000',
    coord: 'GCJ-02',
    listAsOf: LIST_AS_OF,
    asOf: o.asOf || LIST_AS_OF,
    source: o.source || '国内具备测绘资质服务商公开行政区划数据（本机离线保存）',
    note: o.note || '公开数据源尚未提供两江新区正式边界时，按官方新区划把原江北区、渝北区边界合并归一化；个别划转镇街可能有少量偏差。',
    generatedAt: new Date().toLocaleString('zh-CN', { hour12: false }),
    districts,
  };
}

/** 只有中心点、没有边界时也能工作（最近邻兜底） */
function centerOnly(opts) {
  return buildFromGeoJSON({ features: [] }, opts);
}

let cache = null;
let cacheMtime = 0;
let cacheFile = '';

function load(file) {
  const f = file || DEFAULT_FILE;
  let st;
  try { st = fs.statSync(f); } catch (e) { return null; }
  if (cache && cacheFile === f && cacheMtime === st.mtimeMs) return cache;
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!j || j.format !== FORMAT || !Array.isArray(j.districts)) return null;
    cache = j; cacheMtime = st.mtimeMs; cacheFile = f;
    return cache;
  } catch (e) { return null; }
}

function save(file, data) {
  const f = file || DEFAULT_FILE;
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const tmp = f + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, f);
  clearCache();
  return data;
}

function clearCache() { cache = null; cacheMtime = 0; cacheFile = ''; }

function status(file) {
  const j = load(file);
  const list = j ? j.districts : DISTRICTS.map(([name, lng, lat]) => ({ name, center: [lng, lat], rings: [] }));
  return {
    available: !!j,
    count: list.length,
    withBoundary: list.filter((d) => d.rings && d.rings.length).length,
    source: j ? j.source : '',
    asOf: j ? j.asOf : LIST_AS_OF,
    listAsOf: LIST_AS_OF,
    generatedAt: j ? j.generatedAt : '',
  };
}

/**
 * 汇总看板「区域分布」：按经纬度判定，坐标无效才回退到地址文本。
 * @param {Array} rows  [{lng,lat,area,location,name}]
 * @param {Function} fallback  地址兜底函数（沿用 server.js 的 districtOf）
 */
function summarize(rows, fallback, file) {
  const j = load(file);
  const list = j ? j.districts : DISTRICTS.map(([name, lng, lat]) => ({ name, center: [lng, lat], rings: [], bbox: null }));
  const map = new Map();
  (rows || []).forEach((r) => {
    let name = '';
    const lng = Number(r.lng), lat = Number(r.lat);
    if (validCoord(lng, lat)) name = resolve(lng, lat, list).name;
    if (!name && fallback) name = normalizeName(fallback(r)) || '';
    // 地址兜底只接受现行 37 区县名；「重庆市」这类市级结果一律归未识别
    if (!DISTRICTS.some((d) => d[0] === name)) name = '未识别';
    let g = map.get(name);
    if (!g) { g = { name, count: 0, area: 0 }; map.set(name, g); }
    g.count += 1;
    g.area += Number(r.area) || 0;
  });
  return [...map.values()]
    .map((g) => ({ name: g.name, count: g.count, area: Math.round(g.area * 100) / 100 }))
    .sort((a, b) => b.count - a.count || b.area - a.area);
}

module.exports = {
  DEFAULT_FILE, FORMAT, LIST_AS_OF, DISTRICTS, ALIASES,
  normalizeName, validCoord, bboxOfRings, pointInRing, resolve,
  buildFromGeoJSON, centerOnly, load, save, clearCache, status, summarize,
};
