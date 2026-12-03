'use strict';
/**
 * mapconfig —— 地图服务商配置（腾讯地图 / 天地图）与服务端地理编码代理。
 *
 * 设计目标：把「用哪家地图、用什么 Key」集中到系统设置里，前端地图页不再硬编码
 * 任何服务商，全部通过 /api/map/config 获取当前配置，由适配层加载对应 SDK。
 *
 * 密钥说明：地图厂商的浏览器端 Key 本身就会出现在前端脚本里（这是厂商的设计），
 * 本系统只要求「登录后可读取、仅系统管理员可修改」，避免被未授权人员篡改。
 */
const store = require('./store.js');
const repo = require('./repo.js');
const offlinemap = require('./offlinemap.js');
const http = require('http');
const https = require('https');
const { URL } = require('url');

/** 重庆市江北区（默认视野中心） */
const DEFAULT_CENTER = { lat: 29.5889, lng: 106.5515, zoom: 12 };

const DEFAULT_MAP = () => ({
  provider: 'tmap',
  keys: { tmap: '', tianditu: '' },
  center: Object.assign({}, DEFAULT_CENTER),
  // 离线地图：auto = 在线地图不可用时自动降级到本机离线数据包
  offline: { auto: true, region: offlinemap.REGION },
});

/** 各服务商默认接口地址：sdkBase = JS SDK 加载地址；apiBase = 服务端数据接口地址
 *  （地理编码 / 搜索 / 逆编码 / 行政区划边界）。系统管理员可在「系统设置 → 地图服务」中覆盖，
 *  用于内网通过自建网关 / 反向代理访问地图服务。 */
const DEFAULT_ENDPOINTS = {
  tmap:     { sdkBase: 'https://map.qq.com/api/gljs',     apiBase: 'https://apis.map.qq.com' },
  tianditu: { sdkBase: 'https://api.tianditu.gov.cn/api', apiBase: 'https://api.tianditu.gov.cn' },
};

/** 规整接口地址：去除首尾空白与末尾斜杠；为空时回落默认地址 */
function normEndpoint(v, dflt) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return dflt || '';
  return s.replace(/\/+$/, '');
}

/** 拼接接口基址与路径，自动避免双斜杠 */
function joinEndpoint(base, path) {
  const b = String(base || '').replace(/\/+$/, '');
  const p = String(path || '').replace(/^\/+/, '');
  return b + '/' + p;
}

/**
 * 服务商清单：name/label 用于设置页展示，steps 是「如何注册并获取 Key」的指引。
 * 新增服务商时只需在这里加一项，并在前端 web/src/00-geo.js 里实现对应适配器。
 */
const PROVIDERS = [
  {
    key: 'tmap',
    name: '腾讯地图',
    sdk: 'JavaScript API GL',
    keyLabel: 'Key（腾讯位置服务）',
    keyPlaceholder: '例如：ABCDE-XXXXX-XXXXX-XXXXX-XXXXX-XXXXX',
    coord: 'GCJ-02（火星坐标）',
    consoleUrl: 'https://lbs.qq.com/dev/console/application/mine',
    docUrl: 'https://lbs.qq.com/javascript_gl/guide-start.html',
    needServices: ['JavaScript GL（地图显示）', 'WebServiceAPI（地址解析）'],
    steps: [
      { t: '注册并登录腾讯位置服务', d: '打开控制台，可用 QQ / 微信扫码登录，个人开发者即可申请。', url: 'https://lbs.qq.com/dev/console/application/mine' },
      { t: '创建应用', d: '左侧「应用管理」→「我的应用」→ 创建应用，填写应用名称（如：房产土地管理系统）与类型。' },
      { t: '添加 Key 并勾选服务', d: '在应用下点「添加 Key」，勾选「JavaScript GL」用于地图显示、「WebServiceAPI」用于地址解析；「SDK」「微信小程序」等按需选择。' },
      { t: '配置域名白名单（生产必做）', d: 'Key 的「启用产品 → WebServiceAPI / JavaScript GL」里可填域名白名单，只填自己的部署域名（不带 http://）。本机调试可填 127.0.0.1 或留空。' },
      { t: '复制 Key 填入本页', d: '保存后控制台会显示一串 Key，复制粘贴到上方输入框，点「测试连接」验证。' },
    ],
    notes: [
      '未配置域名白名单的 Key 一旦泄露可能被他人盗用，正式部署务必设置白名单。',
      '本系统自带的内置预览环境可免 Key 直连腾讯地图（由运行环境代理密钥），此时 Key 留空即可；正式部署建议填入自己的 Key。',
      '免费额度足够日常使用；若批量地址解析较多，可在控制台查看配额。',
    ],
  },
  {
    key: 'tianditu',
    name: '天地图',
    sdk: 'JavaScript API 4.0',
    keyLabel: '密钥 tk（天地图）',
    keyPlaceholder: '例如：a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
    coord: 'CGCS2000（≈ WGS84）',
    consoleUrl: 'https://console.tianditu.gov.cn/api/key',
    docUrl: 'http://lbs.tianditu.gov.cn/api/js4.0/examples.html',
    needServices: ['地图 API（浏览器端）', '地理编码服务 / 逆地理编码服务'],
    steps: [
      { t: '注册账号并完成实名认证', d: '打开天地图控制台注册，个人用户需实名认证（姓名 + 身份证），企业用户需营业执照，审核一般很快。', url: 'https://console.tianditu.gov.cn/api/key' },
      { t: '创建应用：类型选「浏览器端」', d: '进入「应用管理」→「创建应用」，应用类型选择「浏览器端」（用于页面地图显示），填写应用名称与简介。' },
      { t: '再建一个「服务端」应用（如需地址解析）', d: '「一键地址解析」「批量地址解析」走服务端接口，需要单独建一个「服务端」应用，并在服务类型里勾选「地理编码服务」和「逆地理编码服务」。' },
      { t: '填写域名白名单', d: '浏览器端应用需填域名白名单：本机调试填 127.0.0.1，正式部署填实际域名（不带 http://）。服务端应用填服务器出口 IP 或不填。' },
      { t: '复制密钥 tk 填入本页', d: '提交后列表里会显示「密钥（tk）」，复制填入上方输入框，点「测试连接」验证（服务端应用才能测通地理编码）。' },
    ],
    notes: [
      '天地图为国家地理信息公共服务平台，坐标系是 CGCS2000（与 WGS84 差值在厘米级）。系统内的坐标按 GCJ-02 存储，切到天地图会自动换算，点位不会整体偏移。',
      '天地图是免费服务但有日调用配额，超限会返回错误；批量解析建议分批进行。',
      '若只填了浏览器端密钥，地图可正常显示，但「地址批量解析」会因服务端权限不足而失败。',
    ],
  },
  {
    key: 'offline',
    name: '离线地图（重庆市）',
    sdk: '本地瓦片渲染（无需外网 / 无需密钥）',
    keyLabel: '无需密钥',
    keyPlaceholder: '离线地图不需要密钥',
    coord: 'GCJ-02（与系统存储坐标一致）',
    consoleUrl: '',
    docUrl: '',
    offline: true,
    needServices: ['本机离线地图数据包（重庆市）'],
    steps: [
      { t: '下载离线数据包', d: '在下方「离线地图数据」卡片点「下载 / 更新数据包」，系统会把重庆市范围内的底图瓦片抓到本机 data/offline/chongqing/。首次约 90MB，按网络情况需 1–5 分钟。' },
      { t: '在内网机器之间迁移', d: '无法联网的机器可先在有网的机器导出 zip，再用「导入数据包」上传；数据包只落在本机，不进仓库、不随安装包分发。' },
      { t: '选择本项并保存', d: '把「离线地图（重庆市）」选为当前服务商并保存，重新进入地图标注 / 房产预览即可完全离线使用。' },
      { t: '断网自动切换（可选）', d: '保持「在线地图不可用时自动切换」开启，平时仍用在线地图；一旦探测到外网不通，系统会自动改用离线底图，无需人工干预。' },
    ],
    notes: [
      '离线底图覆盖重庆市全域（z8–z12）、主城区（z13–z14）、核心城区（z15–z16）；放大到更高层级时自动用父级瓦片放大显示，清晰度会下降但位置准确。',
      '离线模式下的点位、多边形、行政边界、信息窗等功能与在线完全一致；地址解析 / 地点搜索仍需要服务器能访问在线地图服务并已配置密钥。',
      '底图瓦片来自国内具备测绘资质的地图服务商，仅供本机离线浏览，版权归服务商所有，请勿对外分发或商用。',
    ],
  },
];

const PROVIDER_KEYS = PROVIDERS.map((p) => p.key);
const ONLINE_PROVIDER_KEYS = PROVIDER_KEYS.filter((k) => k !== 'offline');

/** 读取并补齐默认字段（配置存在 settings 表的 map 键里） */
async function get() {
  const base = DEFAULT_MAP();
  const cur = (await repo.settings.get('map')) || {};
  const out = {
    provider: PROVIDER_KEYS.indexOf(cur.provider) >= 0 ? cur.provider : base.provider,
    keys: Object.assign({}, base.keys, cur.keys || {}),
    center: Object.assign({}, base.center, cur.center || {}),
    offline: Object.assign({}, base.offline, (cur.offline && typeof cur.offline === 'object') ? cur.offline : {}),
  };
  out.offline.auto = out.offline.auto !== false;
  // 接口地址：默认 < 已存（留空则回落默认）；离线地图没有外部接口，不生成条目
  const eps = (cur.endpoints && typeof cur.endpoints === 'object') ? cur.endpoints : {};
  const endpoints = {};
  ONLINE_PROVIDER_KEYS.forEach((k) => {
    const d = DEFAULT_ENDPOINTS[k] || { sdkBase: '', apiBase: '' };
    const e = eps[k] || {};
    endpoints[k] = {
      sdkBase: normEndpoint(e.sdkBase, d.sdkBase),
      apiBase: normEndpoint(e.apiBase, d.apiBase),
    };
  });
  out.endpoints = endpoints;
  return out;
}

/** 覆盖写入（仅系统管理员） */
async function set(patch) {
  const cur = await get();
  const next = {
    provider: PROVIDER_KEYS.indexOf(patch.provider) >= 0 ? patch.provider : cur.provider,
    keys: Object.assign({}, cur.keys, patch.keys || {}),
    center: Object.assign({}, cur.center, patch.center || {}),
    offline: Object.assign({}, cur.offline, (patch.offline && typeof patch.offline === 'object') ? patch.offline : {}),
  };
  next.offline.auto = next.offline.auto !== false;
  const cl = Number(next.center.lat);
  const cg = Number(next.center.lng);
  const cz = Number(next.center.zoom);
  next.center = {
    lat: Number.isFinite(cl) ? Math.max(-90, Math.min(90, cl)) : DEFAULT_CENTER.lat,
    lng: Number.isFinite(cg) ? Math.max(-180, Math.min(180, cg)) : DEFAULT_CENTER.lng,
    zoom: Number.isFinite(cz) ? Math.max(1, Math.min(20, Math.round(cz))) : DEFAULT_CENTER.zoom,
  };
  // 接口地址：默认 < 已存 < 提交（留空保存即回落默认）
  const eps = (patch.endpoints && typeof patch.endpoints === 'object') ? patch.endpoints : {};
  const endpoints = {};
  ONLINE_PROVIDER_KEYS.forEach((k) => {
    const d = DEFAULT_ENDPOINTS[k] || { sdkBase: '', apiBase: '' };
    const e = eps[k] || {};
    endpoints[k] = {
      sdkBase: normEndpoint(e.sdkBase, d.sdkBase),
      apiBase: normEndpoint(e.apiBase, d.apiBase),
    };
  });
  next.endpoints = endpoints;
  await repo.settings.set('map', next);
  offlinemap.resetPing(); // 管理员主动调整后重新探测，避免旧缓存继续强制离线
  return next;
}

/** 设置页用：完整配置 + 服务商清单（含注册指引）+ 离线数据包状态 */
async function adminView() {
  const c = await get();
  return {
    map: c,
    providers: PROVIDERS,
    defaultCenter: DEFAULT_CENTER,
    defaultEndpoints: DEFAULT_ENDPOINTS,
    offline: offlinemap.status(),
    online: await offlinemap.ping(), // 设置页提示「断网自动切换」当前是否会触发
  };
}

/**
 * 前端地图加载用：当前生效服务商 + Key + 默认视野 + 离线包信息。
 *
 * 自动降级在服务端判定：配置了离线包且开启 auto 时，服务端探测在线地图可达性
 * （结果带缓存），不通就把 effectiveProvider 切成 offline 一并返回。前端因此
 * 不需要额外请求，也不会出现「先加载在线 SDK、失败后再重建」的闪烁。
 */
async function publicConfig() {
  const c = await get();
  const info = offlinemap.publicInfo();
  const offline = Object.assign({}, info, { auto: c.offline.auto !== false });
  let provider = c.provider;
  let offlineFallback = false;
  if (provider !== 'offline' && offline.available && offline.auto && !(await offlinemap.ping())) {
    provider = 'offline';
    offlineFallback = true;
  }
  const p = PROVIDERS.find((x) => x.key === provider) || PROVIDERS[0];
  const key = (c.keys[provider] || '').trim();
  return {
    provider,
    configuredProvider: c.provider,
    serviceProvider: serviceProvider(c), // 离线模式下地址解析实际复用的在线服务商（决定坐标换算）
    offlineFallback,
    providerName: p.name,
    providerSdk: p.sdk,
    coord: p.coord,
    key,
    hasKey: !!key,
    center: c.center,
    endpoints: c.endpoints,
    offline,
  };
}

/**
 * 离线模式下服务端地理编码 / 搜索 / 逆编码仍尽量复用已配置密钥的在线服务商
 * （服务器可能通外网，只是浏览器侧无法加载在线地图）。无密钥时返回 ''。
 */
function serviceProvider(c) {
  if (c.provider !== 'offline') return c.provider;
  return ONLINE_PROVIDER_KEYS.find((k) => String(c.keys[k] || '').trim()) || '';
}

function maskKey(k) {
  if (!k) return '';
  if (k.length <= 8) return k.slice(0, 2) + '****';
  return k.slice(0, 4) + '****' + k.slice(-4);
}

/* ------------------------------ 服务端请求 ------------------------------ */

/**
 * 服务端 GET JSON（内置 http/https，不依赖 fetch —— Android 内置 Node
 * 运行时（nodejs-mobile）是精简构建，不保证带 undici/fetch）。
 * headers 可选：天地图「浏览器端」密钥需要带浏览器 UA 才肯放行。
 */
function httpJson(url, timeoutMs, headers) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('非法的 URL：' + url)); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(url, { timeout: timeoutMs || 8000, headers: headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let j = null;
        try { j = JSON.parse(text); } catch (e) { /* 非 JSON */ }
        resolve({ status: res.statusCode, json: j, text });
      });
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

/* ------------------------------ 瓦片代理 ------------------------------ */
/**
 * 天地图把应用分成「浏览器端」和「服务端」两类，服务端密钥不允许浏览器
 * 直接请求瓦片（带浏览器 UA 时返回 403「权限类型错误」，JSON 响应又会被
 * 浏览器的 ORB 拦截，最终表现为地图整片空白）。由后端转发瓦片即可正常
 * 拿到图片：后端请求不带浏览器 UA，服务端密钥合法可用。
 *
 * 安全约束：目标域名与路径严格白名单（防 SSRF），密钥一律取系统配置，
 * 不接受前端传入的 tk；瓦片坐标只接受纯数字。
 */
function httpBuffer(url, timeoutMs, headers) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('非法的 URL')); return; }
    const mod = u.protocol === 'https:' ? https : http;
    const req = mod.get(url, { timeout: timeoutMs || 10000, headers: headers || {} }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        type: res.headers['content-type'] || 'image/png',
        buf: Buffer.concat(chunks),
      }));
    });
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
  });
}

/** 天地图「浏览器端」密钥要求带浏览器 UA，「服务端」密钥则不能带，故两套请求姿势都要试 */
const TD_BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const TILE_HOST_RE = /^t[0-7]\.tianditu\.(gov\.cn|com)$/;
const TILE_PATH_RE = /^\/(vec|cva|img|cia|cta|ter|ibo)_([cw])\/wmts$/;

/** 校验并构造天地图瓦片上游地址，返回 { status, type, buf } */
async function fetchTile(rawBase, col, row, matrix) {
  let u;
  try { u = new URL(String(rawBase || '')); } catch (e) { throw new Error('非法瓦片地址'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('非法瓦片协议');
  if (!TILE_HOST_RE.test(u.hostname)) throw new Error('非法瓦片域名');
  const pm = TILE_PATH_RE.exec(u.pathname);
  if (!pm) throw new Error('非法瓦片路径');
  if (![col, row, matrix].every((v) => /^\d{1,7}$/.test(String(v == null ? '' : v)))) {
    throw new Error('非法瓦片坐标');
  }
  const c = await get();
  const key = String(c.keys.tianditu || '').trim();
  if (!key) throw new Error('未配置天地图密钥');

  // 只保留官方固定参数，忽略前端传来的任何查询串
  const target = new URL(u.pathname, u.protocol + '//' + u.hostname);
  target.searchParams.set('SERVICE', 'WMTS');
  target.searchParams.set('REQUEST', 'GetTile');
  target.searchParams.set('VERSION', '1.0.0');
  target.searchParams.set('LAYER', pm[1]);
  target.searchParams.set('STYLE', 'default');
  // 图层坐标系：c = 经纬度投影（默认视野），w = 墨卡托；与 SDK 原始路径保持一致
  target.searchParams.set('TILEMATRIXSET', pm[2]);
  target.searchParams.set('FORMAT', 'tiles');
  target.searchParams.set('tk', key);
  target.searchParams.set('TILECOL', String(col));
  target.searchParams.set('TILEROW', String(row));
  target.searchParams.set('TILEMATRIX', String(matrix));
  const url = target.toString();

  let r = await httpBuffer(url, 10000);
  // 兼容「浏览器端」密钥：若服务端方式被拒，带浏览器 UA 再试一次
  if (r.status !== 200 || !/^image\//.test(r.type)) {
    try {
      const r2 = await httpBuffer(url, 10000, {
        'User-Agent': TD_BROWSER_UA,
      });
      if (r2.status === 200 && /^image\//.test(r2.type)) r = r2;
    } catch (e) { /* 保留首次结果 */ }
  }
  return r;
}

/** 取某服务商的「数据接口地址」（已回落默认） */
async function apiBaseOf(pk) {
  const c = await get();
  const d = DEFAULT_ENDPOINTS[pk] || DEFAULT_ENDPOINTS.tmap;
  const e = (c.endpoints && c.endpoints[pk]) || {};
  return normEndpoint(e.apiBase, d.apiBase);
}

/** 连通性测试：用一次地理编码请求验证 Key 是否可用 */
async function testKey(provider, key) {
  if (provider === 'offline') {
    const s = offlinemap.status();
    return s.available
      ? { ok: true, msg: '离线地图数据包可用：' + (s.info.region || '重庆市') + '，共 ' + s.info.tiles + ' 片瓦片，无需密钥' }
      : { ok: false, msg: '本机还没有离线地图数据包，请先在「离线地图数据」卡片下载或导入' };
  }
  const k = String(key || '').trim();
  if (!k) {
    return provider === 'tmap'
      ? { ok: false, msg: '未填写 Key：将尝试使用运行环境的免密钥代理（仅内置预览环境有效）' }
      : { ok: false, msg: '未填写密钥 tk，无法验证' };
  }
  const base = await apiBaseOf(provider);
  try {
    if (provider === 'tianditu') {
      const url = joinEndpoint(base, 'geocoder?ds=' + encodeURIComponent(JSON.stringify({ keyWord: '重庆市江北区' })) + '&tk=' + encodeURIComponent(k));
      const r = await httpJson(url, 8000);
      const j = r.json || {};
      if (r.status !== 200) return { ok: false, msg: 'HTTP ' + r.status + '，天地图未返回正常结果' };
      if (j.status === '0' && j.location) return { ok: true, msg: '地理编码正常：重庆市江北区 → ' + j.location.lon + ', ' + j.location.lat };
      return { ok: false, msg: '天地图返回：' + (j.msg || j.status || r.text.slice(0, 120)) + '（若为「无权限」，请确认该密钥是「服务端」应用且已勾选地理编码服务）' };
    }
    const url = joinEndpoint(base, 'ws/geocoder/v1/?address=' + encodeURIComponent('重庆市江北区') + '&key=' + encodeURIComponent(k));
    const r = await httpJson(url, 8000);
    const j = r.json || {};
    if (r.status !== 200) return { ok: false, msg: 'HTTP ' + r.status + '，腾讯位置服务未返回正常结果' };
    if (j.status === 0 && j.result) return { ok: true, msg: '地理编码正常：重庆市江北区 → ' + j.result.location.lng + ', ' + j.result.location.lat };
    return { ok: false, msg: '腾讯位置服务返回：' + (j.message || j.status || '未知错误') + '（请确认已勾选 WebServiceAPI）' };
  } catch (e) {
    const msg = e && e.name === 'AbortError' ? '请求超时，请检查服务器能否访问地图服务' : (e.message || String(e));
    return { ok: false, msg: '连接失败：' + msg };
  }
}

/** 地理编码（地址 → 坐标）；返回 { lng, lat } 或 null */
async function geocode(address) {
  const c = await get();
  const sp = serviceProvider(c);
  const key = sp ? (c.keys[sp] || '').trim() : '';
  const addr = String(address || '').trim();
  if (!addr || !key) return null;
  const base = await apiBaseOf(sp);
  try {
    if (sp === 'tianditu') {
      const url = joinEndpoint(base, 'geocoder?ds=' + encodeURIComponent(JSON.stringify({ keyWord: addr })) + '&tk=' + encodeURIComponent(key));
      const r = await httpJson(url, 8000);
      const j = r.json || {};
      if (j.status === '0' && j.location) {
        const lng = Number(j.location.lon);
        const lat = Number(j.location.lat);
        if (Number.isFinite(lng) && Number.isFinite(lat)) return { lng, lat, raw: j.location };
      }
      return null;
    }
    const url = joinEndpoint(base, 'ws/geocoder/v1/?address=' + encodeURIComponent(addr) + '&key=' + encodeURIComponent(key));
    const r = await httpJson(url, 8000);
    const j = r.json || {};
    if (j.status === 0 && j.result && j.result.location) {
      const lng = Number(j.result.location.lng);
      const lat = Number(j.result.location.lat);
      if (Number.isFinite(lng) && Number.isFinite(lat)) return { lng, lat, raw: j.result };
    }
    return null;
  } catch (e) {
    return null;
  }
}

/**
 * 地点搜索（关键词 → 候选地点列表）。
 * 返回 { ok, msg, items:[{ title, address, lng, lat }] }，坐标为服务商原生坐标系
 * （腾讯 WebService = GCJ-02，天地图 = CGCS2000），由前端适配层统一换算成 GCJ-02 后再用。
 */
async function search(keyword, limit) {
  const c = await get();
  const sp = serviceProvider(c);
  const key = sp ? (c.keys[sp] || '').trim() : '';
  const kw = String(keyword || '').trim();
  const n = Math.max(1, Math.min(20, Number(limit) || 10));
  if (!kw) return { ok: false, msg: '缺少搜索关键词', items: [] };
  if (!key) return { ok: false, msg: '未配置地图服务密钥，无法搜索地点', items: [] };

  const base = await apiBaseOf(sp);
  try {
    if (sp === 'tianditu') {
      // 天地图搜索服务 v2：queryType=12 普通搜索，mapBound 限定中国范围
      const postStr = JSON.stringify({
        keyWord: kw, level: 12, mapBound: '73,3,136,54', queryType: 12, count: n, start: 0,
      });
      const url = joinEndpoint(base, 'v2/search?postStr=' + encodeURIComponent(postStr))
        + '&type=query&tk=' + encodeURIComponent(key);
      const r = await httpJson(url, 8000);
      const j = r.json || {};
      const raw = [].concat(j.pois || [], j.areaData || []);
      const items = raw.map((p) => {
        if (!p) return null;
        let lng = NaN, lat = NaN;
        if (typeof p.lonlat === 'string') {
          const ab = p.lonlat.split(/[,\s]+/);
          lng = Number(ab[0]); lat = Number(ab[1]);
        } else if (p.point) { lng = Number(p.point.lon); lat = Number(p.point.lat); }
        else { lng = Number(p.lon); lat = Number(p.lat); }
        if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
        return { title: String(p.name || kw), address: String(p.address || ''), lng, lat };
      }).filter(Boolean).slice(0, n);
      if (items.length) return { ok: true, items };
      return { ok: false, msg: '天地图未返回搜索结果：' + (j.msg || j.status || '无匹配地点'), items: [] };
    }

    // 腾讯位置服务：关键词输入提示（WebServiceAPI）
    const url = joinEndpoint(base, 'ws/place/v1/suggestion/?keyword=' + encodeURIComponent(kw))
      + '&page_size=' + n + '&key=' + encodeURIComponent(key);
    const r = await httpJson(url, 8000);
    const j = r.json || {};
    const items = (j.data || []).map((d) => {
      const loc = d && d.location;
      const lng = Number(loc && loc.lng);
      const lat = Number(loc && loc.lat);
      if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
      return {
        title: String(d.title || d.name || kw),
        address: String(d.address || (d.ad_info && d.ad_info.district) || ''),
        lng, lat,
      };
    }).filter(Boolean).slice(0, n);
    if (items.length) return { ok: true, items };
    return { ok: false, msg: '腾讯位置服务未返回搜索结果：' + (j.message || j.status || '无匹配地点'), items: [] };
  } catch (e) {
    const msg = e && e.name === 'AbortError' ? '请求超时，请检查服务器能否访问地图服务' : (e.message || String(e));
    return { ok: false, msg: '地点搜索失败：' + msg, items: [] };
  }
}

/** 逆地理编码（坐标 → 地址）；返回字符串或 '' */
async function reverse(lng, lat) {
  const c = await get();
  const sp = serviceProvider(c);
  const key = sp ? (c.keys[sp] || '').trim() : '';
  if (!key || !Number.isFinite(lng) || !Number.isFinite(lat)) return '';
  const base = await apiBaseOf(sp);
  try {
    if (sp === 'tianditu') {
      const url = joinEndpoint(base, 'geocoder?postStr=')
        + encodeURIComponent(JSON.stringify({ lon: Number(lng.toFixed(6)), lat: Number(lat.toFixed(6)), ver: 1 }))
        + '&type=geocode&tk=' + encodeURIComponent(key);
      const r = await httpJson(url, 8000);
      const j = r.json || {};
      const res = j.result || {};
      return String(res.formatted_address || (res.addressComponent && res.addressComponent.address) || '');
    }
    const url = joinEndpoint(base, 'ws/geocoder/v1/?location=' + encodeURIComponent(lat + ',' + lng) + '&key=' + encodeURIComponent(key));
    const r = await httpJson(url, 8000);
    const j = r.json || {};
    if (j.status === 0 && j.result) {
      return String(j.result.address || (j.result.formatted_addresses && j.result.formatted_addresses.recommend) || '');
    }
    return '';
  } catch (e) {
    return '';
  }
}

/* ------------------------------ 行政区划边界 ------------------------------ */

/** 边界缓存（进程内）：provider|区名|精度 → 结果。避免反复消耗服务商调用额度 */
const DIST_CACHE = new Map();

/* 坐标换算：与前端 00-geo.js 同一套算法。系统统一按 GCJ-02 存储，
   天地图返回的是 CGCS2000（≈WGS84），需要换算后入库口径才与资产点位一致。 */
const GCJ_PI = Math.PI;
const GCJ_A = 6378245.0;
const GCJ_EE = 0.00669342162296594323;

function gcjTLat(x, y) {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += (20.0 * Math.sin(6.0 * x * GCJ_PI) + 20.0 * Math.sin(2.0 * x * GCJ_PI)) * 2.0 / 3.0;
  ret += (20.0 * Math.sin(y * GCJ_PI) + 40.0 * Math.sin(y / 3.0 * GCJ_PI)) * 2.0 / 3.0;
  ret += (160.0 * Math.sin(y / 12.0 * GCJ_PI) + 320 * Math.sin(y * GCJ_PI / 30.0)) * 2.0 / 3.0;
  return ret;
}

function gcjTLng(x, y) {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += (20.0 * Math.sin(6.0 * x * GCJ_PI) + 20.0 * Math.sin(2.0 * x * GCJ_PI)) * 2.0 / 3.0;
  ret += (20.0 * Math.sin(y * GCJ_PI) + 40.0 * Math.sin(y / 3.0 * GCJ_PI)) * 2.0 / 3.0;
  ret += (150.0 * Math.sin(x / 12.0 * GCJ_PI) + 300.0 * Math.sin(x / 30.0 * GCJ_PI)) * 2.0 / 3.0;
  return ret;
}

function wgs84ToGcj02(lng, lat) {
  if (!(lng > 72.004 && lng < 137.8347 && lat > 0.8293 && lat < 55.8271)) return { lng, lat };
  let dLat = gcjTLat(lng - 105.0, lat - 35.0);
  let dLng = gcjTLng(lng - 105.0, lat - 35.0);
  const radLat = lat / 180.0 * GCJ_PI;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / ((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic) * GCJ_PI);
  dLng = (dLng * 180.0) / (GCJ_A / sqrtMagic * Math.cos(radLat) * GCJ_PI);
  return { lng: lng + dLng, lat: lat + dLat };
}

/** 腾讯返回的 polygon 是扁平点串 [lng,lat,lng,lat,…]，转成 [{lng,lat}] */
function flatToRing(flat) {
  const out = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const lng = Number(flat[i]);
    const lat = Number(flat[i + 1]);
    if (Number.isFinite(lng) && Number.isFinite(lat)) out.push({ lng, lat });
  }
  return out;
}

/** 腾讯行政区划索引缓存（struct_type=1 嵌套结构，含父子关系） */
let LIST_IDX = null;

async function tmapIndex(key, base) {
  if (LIST_IDX) return LIST_IDX;
  const r = await httpJson(joinEndpoint(base, 'ws/district/v1/list?struct_type=1&key=' + encodeURIComponent(key)), 15000);
  const idx = new Map();
  (function walk(ns, parent) {
    (ns || []).forEach((n) => {
      const rec = { id: n.id, fullname: n.fullname, name: n.name, parentId: parent };
      [n.fullname, n.name].forEach((k) => {
        if (!k) return;
        if (!idx.has(k)) idx.set(k, []);
        idx.get(k).push(rec);
      });
      walk(n.districts, n.id);
    });
  })((r.json || {}).result || [], '');
  LIST_IDX = idx;
  return idx;
}

/**
 * 在索引里查找区县。
 * 区县重名很常见 —— 实测「江北区」同时存在于重庆和浙江宁波，直接按名称全局匹配
 * 会把宁波的边界画到重庆上，所以只要给出了所属市，就必须在市级子节点中匹配。
 */
function lookupDistrict(idx, nm, city) {
  const arr = idx.get(nm) || [];
  if (!arr.length) return null;
  if (city) {
    const cs = idx.get(city) || [];
    if (cs.length) {
      const ids = new Set(cs.map((x) => x.id));
      const hit = arr.find((x) => ids.has(x.parentId));
      // 该市下确实没有这个区县：宁可不画，也绝不能画到别的省去
      return hit || null;
    }
  }
  return arr.length === 1 ? arr[0] : null; // 无上下文且存在重名，判定不确定，跳过
}

/** 腾讯：区县名 → adcode → 边界多边形（文档要求 get_polygon 仅在 keyword 为单个 adcode 时生效） */
async function districtTmap(nm, key, mo, city, base) {
  const idx = await tmapIndex(key, base);
  const hit = lookupDistrict(idx, nm, city);
  if (!hit) {
    return {
      ok: false,
      msg: city
        ? '腾讯位置服务的行政区划数据里，' + city + '下没有「' + nm + '」，无法勾绘该区边界（可改用国家权威数据源：在系统设置切换/配置天地图服务端密钥）'
        : '腾讯位置服务未找到「' + nm + '」的行政区划数据（若该名称存在重名，请提供更完整的名称）',
      rings: [],
    };
  }
  const d = await httpJson(joinEndpoint(base, 'ws/district/v1/search?keyword=')
    + encodeURIComponent(hit.id) + '&get_polygon=2&max_offset=' + mo + '&key=' + encodeURIComponent(key), 12000);
  const it = (((d.json || {}).result || [])[0] || [])[0];
  if (!it || !it.polygon || !it.polygon.length) {
    return { ok: false, msg: '「' + nm + '」未返回边界数据', rings: [] };
  }
  const rings = it.polygon.map(flatToRing).filter((r) => r.length >= 3);
  if (!rings.length) return { ok: false, msg: '「' + nm + '」边界数据为空', rings: [] };
  return { ok: true, msg: '', name: nm, rings, source: '腾讯位置服务' };
}

/**
 * 天地图行政区划 V2.0 请求。
 *
 * 旧版 /administrative（postStr + type=query）已下线：线上请求会被天地图
 * 的 WAF 直接以 418「您的请求疑似攻击行为」HTML 页拦截，永远拿不到 JSON。
 * 现行接口为 /v2/administrative?keyword=…&childLevel=0&extensions=true&tk=…
 *
 * 两种密钥类型都要兼容：服务端密钥不能带浏览器 UA，浏览器端密钥则必须带
 * （否则 403「权限类型错误」），所以第一次直连、失败后带 UA 重试一次。
 */
async function tdAdministrative(base, key, params) {
  const qs = Object.keys(params)
    .map((k) => k + '=' + encodeURIComponent(params[k]))
    .join('&') + '&tk=' + encodeURIComponent(key);
  const url = joinEndpoint(base, 'v2/administrative') + '?' + qs;
  let r = await httpJson(url, 12000);
  if (!r.json || Number(r.json.status) !== 200) {
    try {
      const r2 = await httpJson(url, 12000, { 'User-Agent': TD_BROWSER_UA });
      if (r2.json && Number(r2.json.status) === 200) r = r2;
    } catch (e) { /* 保留首次结果 */ }
  }
  return r;
}

/** 解析 WKT 边界（POLYGON / MULTIPOLYGON，坐标为「经度 纬度」）为环数组 */
function parseWktRings(wkt) {
  const s = String(wkt || '');
  if (!s || s.indexOf('POLYGON') < 0 || s.indexOf('EMPTY') >= 0) return [];
  const rings = [];
  const re = /\(\(([^()]*)\)\)/g;
  let m;
  while ((m = re.exec(s))) {
    const pts = m[1].split(',').map((seg) => {
      const ab = seg.trim().split(/\s+/);
      const lng = Number(ab[0]);
      const lat = Number(ab[1]);
      return Number.isFinite(lng) && Number.isFinite(lat) ? { lng, lat } : null;
    }).filter(Boolean);
    if (pts.length >= 3) rings.push(pts);
  }
  return rings;
}

/**
 * 天地图：行政区划查询（V2.0），返回境界面 rings。
 * 天地图是国家基础地理信息数据源，区县数据比商业地图厂商完整（含江北、渝北等）。
 */
async function districtTianditu(nm, key, base, city) {
  const r = await tdAdministrative(base, key, {
    keyword: nm, childLevel: 0, extensions: 'true',
  });
  const j = r.json;
  if (!j) {
    return { ok: false, msg: '天地图返回了非 JSON 内容（接口地址或密钥可能被拦截）', rings: [] };
  }
  if (Number(j.status) !== 200) {
    return { ok: false, msg: '天地图返回：' + (j.msg || j.status || '未知错误'), rings: [] };
  }
  let list = ((j.data || {}).district) || [];
  if (!list.length) {
    return {
      ok: false,
      msg: '天地图未返回「' + nm + '」的边界（该区县可能已并入新区，或密钥未开通行政区划服务）',
      rings: [],
    };
  }
  // 同名区县（朝阳区、城关区等）消歧：先解析所属市的 GB，再取 pgb 匹配的那条
  if (list.length > 1 && city) {
    try {
      const cr = await tdAdministrative(base, key, { keyword: city, childLevel: 0, extensions: 'false' });
      const cl = ((cr.json || {}).data || {}).district || [];
      const cHit = cl.filter((x) => String(x.name) === city)[0] || cl[0];
      if (cHit && cHit.gb) {
        const same = list.filter((x) => String(x.pgb) === String(cHit.gb));
        if (same.length) list = same;
      }
    } catch (e) { /* 消歧失败就用第一条 */ }
  }
  const hit = list[0];
  const rings = parseWktRings(hit.boundary)
    .map((ring) => ring.map((p) => wgs84ToGcj02(p.lng, p.lat)));
  if (!rings.length) {
    return { ok: false, msg: '天地图未返回「' + nm + '」的边界数据', rings: [] };
  }
  return { ok: true, msg: '', name: nm, rings, source: '天地图' };
}

/**
 * 行政区划边界（区/县级别）。
 * @param {string} name 区县名，如「渝北区」
 * @param {number|{maxOffset?:number, city?:string}} opts
 *        兼容旧写法：直接传数字表示 maxOffset。
 *        city 为所属市（如「重庆市」）—— 用于消解区县重名，强烈建议传入。
 * @returns {Promise<{ok:boolean, msg:string, name:string, rings:Array<Array<{lng:number,lat:number}>>, source?:string}>}
 */
async function district(name, opts) {
  const o = typeof opts === 'number' ? { maxOffset: opts } : (opts || {});
  const nm = String(name || '').trim();
  const city = String(o.city || '').trim();
  if (!nm) return { ok: false, msg: '缺少区县名称', rings: [] };
  const c = await get();
  // 行政区划属国家基础地理数据：只要配置了天地图密钥就优先用它（权威、区县完整，
  // 实测腾讯重庆数据缺江北/渝北）；天地图未配置时才退回当前底图服务商。
  // 这样即便底图仍是腾讯，也能拿到国家权威的区县边界。
  const tdKey = String(c.keys.tianditu || '').trim();
  const useTd = !!tdKey;
  // 离线模式下没有「离线服务商」的在线接口：若服务器仍通外网且有密钥，
  // 复用该在线服务商取边界；否则明确返回提示，不把 'offline' 当服务商去请求。
  const src = useTd ? 'tianditu'
    : (c.provider === 'offline' ? (String(c.keys.tmap || '').trim() ? 'tmap' : '') : c.provider);
  if (!src) return { ok: false, msg: '离线模式下未配置在线地图密钥，无法获取行政区划边界', rings: [] };
  const key = useTd ? tdKey : String(c.keys[src] || '').trim();
  if (!key) return { ok: false, msg: '未配置地图服务密钥，无法获取行政区划边界', rings: [] };

  const mo = Number(o.maxOffset) || 500;
  const ck = src + '|' + (city || '-') + '|' + nm + '|' + mo;
  if (DIST_CACHE.has(ck)) return DIST_CACHE.get(ck);

  const base = await apiBaseOf(src);
  let out;
  try {
    out = useTd
      ? await districtTianditu(nm, key, base, city)
      : await districtTmap(nm, key, mo, city, base);
  } catch (e) {
    out = { ok: false, msg: '行政区划边界获取失败：' + (e.message || String(e)), rings: [] };
  }
  if (out.ok) DIST_CACHE.set(ck, out); // 只缓存成功结果，失败留给下次重试
  return out;
}

/**
 * 从单位全称解析「所属市 + 区县」：重庆市渝北区税务局 → { city:'重庆市', name:'渝北区' }
 * 市局机关这类不含区县的单位返回空 name（不画边界）。
 */
function parseUnitDistrict(unitName) {
  // 先去掉「国家税务总局」等系统前缀，否则会把「总局重庆市」误当成市名
  let s = String(unitName || '').trim().replace(/^国家税务总局/, '');
  // 再去掉省级前缀（甘肃省 / 内蒙古自治区 …）：否则「甘肃省兰州市城关区」
  // 去掉市名后会剩下「甘肃省城关区」，区县名被解析成「甘城关区」而查不到边界。
  s = s.replace(/^[\u4e00-\u9fa5]{2,10}?(?:省|自治区|特别行政区)/, '');
  const cm = s.match(/([\u4e00-\u9fa5]{2,4}市)/);
  const city = cm ? cm[1] : '';
  const rest = s.replace(/([\u4e00-\u9fa5]{2,4}市)/, '').trim();
  const nm = rest.match(/^[\u4e00-\u9fa5]{1,7}(?:自治县|自治旗|[区县])/);
  return { city, name: nm ? nm[0] : '' };
}

/** 清空进程内缓存（供「清除数据」恢复出厂设置时调用，避免旧服务商的边界结果残留） */
function clearCache() {
  DIST_CACHE.clear();
  LIST_IDX = null;
}

module.exports = {
  PROVIDERS, PROVIDER_KEYS, DEFAULT_CENTER, DEFAULT_ENDPOINTS,
  get, set, adminView, publicConfig, maskKey,
  testKey, geocode, reverse, search,
  district, parseUnitDistrict, fetchTile,
  clearCache,
};
