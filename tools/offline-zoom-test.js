'use strict';
/**
 * 离线地图层级 / 视口渲染回归（无需数据库与浏览器，纯 Node + 最小 DOM 桩）。
 *
 * 覆盖这次「顶级单位打开房产预览、地图标注，瓦片长时间加载不出来」的根因：
 *   fitBounds 把视野压到 z7，而离线包最低 z8；旧版只会向上找父级瓦片放大，
 *   不会用高一级子瓦片缩小拼接，结果整屏 0 片瓦片、一个请求都不发。
 *
 * 运行：node tools/offline-zoom-test.js
 */
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'web', 'src', '00b-offline.js');
const MANIFEST = path.join(ROOT, 'data', 'offline', 'chongqing', 'manifest.json');

let pass = 0, fail = 0;
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function step(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + e.message); }
}

/* ---------------- 最小 DOM 桩 ---------------- */
function makeEl(tag) {
  const el = {
    tagName: tag, nodeType: 1, style: {}, children: [], parentNode: null, firstChild: null,
    attrs: {}, _listeners: {},
    clientWidth: 1000, clientHeight: 650, textContent: '', innerHTML: '', dataset: {},
    appendChild(c) {
      if (c.tagName === '#fragment') { c.children.slice().forEach((x) => el.appendChild(x)); return c; }
      c.parentNode = el; el.children.push(c); return c;
    },
    insertBefore(c) { c.parentNode = el; el.children.unshift(c); return c; },
    removeChild(c) {
      const i = el.children.indexOf(c);
      if (i >= 0) el.children.splice(i, 1);
      c.parentNode = null;
      return c;
    },
    remove() {
      if (!el.parentNode) return;
      const i = el.parentNode.children.indexOf(el);
      if (i >= 0) el.parentNode.children.splice(i, 1);
      el.parentNode = null;
    },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    getAttribute(k) { return Object.prototype.hasOwnProperty.call(el.attrs, k) ? el.attrs[k] : null; },
    addEventListener(k, fn) { (el._listeners[k] = el._listeners[k] || []).push(fn); },
    removeEventListener(k, fn) {
      const a = el._listeners[k] || [], i = a.indexOf(fn);
      if (i >= 0) a.splice(i, 1);
    },
    closest(sel) { return sel === 'img[data-id]' && el.attrs['data-id'] ? el : null; },
    contains() { return false; },
    getBoundingClientRect() { return { left: 0, top: 0, width: 1000, height: 650 }; },
  };
  return el;
}
const container = makeEl('div');
const sandbox = {
  console,
  window: { addEventListener() {}, removeEventListener() {} },
  document: {
    getElementById() { return container; },
    createElement(tag) { return makeEl(tag); },
    createElementNS(ns, tag) { return makeEl(tag); },
    createDocumentFragment() {
      const f = makeEl('#fragment');
      Object.defineProperty(f, 'childNodes', { get() { return f.children; } });
      return f;
    },
  },
  getComputedStyle() { return { position: 'relative' }; },
};
vm.runInNewContext(fs.readFileSync(SRC, 'utf8'), sandbox, { filename: SRC });
const G = sandbox.window.GeoOffline;
ok(G && G.OMap && G.resolveTiles, '离线适配器未能加载');

/* ---------------- 数据包层级 ---------------- */
let m = null;
if (fs.existsSync(MANIFEST)) {
  try { m = JSON.parse(fs.readFileSync(MANIFEST, 'utf8')); } catch (e) { m = null; }
}
// 没有本地离线包时用与线上一致的层级结构兜底，保证测试在任何环境都能跑
// 兜底坐标取自重庆市数据包真实 manifest（安装包 stage/data 为空时也能跑）
const levels = (m && m.levels) ? m.levels : [
  { z: 8, rects: [[202, 103, 206, 107]] },
  { z: 9, rects: [[405, 207, 412, 214]] },
  { z: 10, rects: [[811, 415, 825, 428]] },
  { z: 11, rects: [[1622, 830, 1650, 857]] },
  { z: 12, rects: [[3244, 1660, 3301, 1714]] },
  { z: 16, rects: [[52141, 27088, 52199, 27155]] },
];
const levelMap = new Map(levels.map((l) => [Number(l.z), l.rects || []]));
const info = {
  levels: levels.map((l) => ({ z: l.z, rects: l.rects })),
  minZoom: 8, maxZoom: 16, region: '重庆市',
};

/* 复现 fitBounds（与 OMap.fitBounds 同算法），确认顶级单位全览落到 z7 */
function fitBoundsZoom(pts, w, h, pad) {
  const TS = 256;
  function proj(lng, lat, z) {
    const s = TS * Math.pow(2, z);
    const r = Math.max(-85.05, Math.min(85.05, lat)) * Math.PI / 180;
    return { x: (lng + 180) / 360 * s, y: (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * s };
  }
  let a = 180, b = -180, c = 90, d = -90;
  pts.forEach((p) => { a = Math.min(a, p.lng); b = Math.max(b, p.lng); c = Math.min(c, p.lat); d = Math.max(d, p.lat); });
  const iw = Math.max(80, w - pad * 2), ih = Math.max(80, h - pad * 2);
  for (let z = 18; z >= 6; z--) {
    const p = proj(a, d, z), q = proj(b, c, z);
    if (Math.abs(q.x - p.x) <= iw && Math.abs(q.y - p.y) <= ih) return z;
  }
  return 6;
}

const bbox = (m && m.bbox) || [105.17, 28.10, 110.20, 32.22];
const pts = [];
for (let i = 0; i < 1680; i++) {
  pts.push({
    lng: bbox[0] + (bbox[2] - bbox[0]) * ((i * 0.6180339887) % 1),
    lat: bbox[1] + (bbox[3] - bbox[1]) * ((i * 0.7548776662) % 1),
  });
}
pts.push({ lng: bbox[0], lat: bbox[1] }, { lng: bbox[2], lat: bbox[3] });

console.log('离线地图层级 / 视口渲染回归');
step('顶级单位全览 fitBounds 落到 z7（离线包最低 z8）', () => {
  const z = fitBoundsZoom(pts, 1000, 650, 70);
  ok(z === 7, '实际 z=' + z);
});

step('导出 resolveTiles / inRects', () => {
  ok(typeof G.resolveTiles === 'function' && typeof G.inRects === 'function', '未导出');
  ok(G.inRects([[0, 0, 4, 4]], 2, 3) === true, 'inRects 命中判断错误');
  ok(G.inRects([[0, 0, 4, 4]], 5, 3) === false, 'inRects 越界判断错误');
});

step('z7 全览：改用 z8 子瓦片缩小拼接，不再是 0 片', () => {
  const cX = Math.floor((106.5515 + 180) / 360 * 256 * Math.pow(2, 7));
  const cY = Math.floor((1 - Math.log(Math.tan(29.5889 * Math.PI / 180) + 1 / Math.cos(29.5889 * Math.PI / 180)) / Math.PI) / 2 * 256 * Math.pow(2, 7));
  let n = 0, bad = 0;
  for (let ty = Math.floor((cY - 325) / 256); ty <= Math.floor((cY + 325) / 256); ty++) {
    for (let tx = Math.floor((cX - 500) / 256); tx <= Math.floor((cX + 500) / 256); tx++) {
      const list = G.resolveTiles(levelMap, 7, tx, ty);
      list.forEach((t) => {
        n++;
        if (t.z !== 8 || t.size !== 128) bad++;
      });
    }
  }
  ok(n > 0, 'z7 视口仍然 0 片瓦片（旧 bug 未修）');
  ok(bad === 0, 'underzoom 返回的层级/尺寸不对：' + bad + ' 项');
});

step('z8 原生层级：256px 原尺寸瓦片', () => {
  const r = levels.find((l) => l.z === 8).rects[0];
  const list = G.resolveTiles(levelMap, 8, r[0], r[1]);
  ok(list.length === 1 && list[0].z === 8 && list[0].size === 256, 'z8 解析错误');
});

step('超出最高层仍走父级瓦片放大（overzoom 未回归）', () => {
  const r = (levels.find((l) => l.z === 16) || levels[levels.length - 1]).rects[0];
  const z = 17;
  const list = G.resolveTiles(levelMap, z, r[0] * 2, r[1] * 2);
  ok(list.length === 1, 'overzoom 未命中');
  ok(list[0].z < z && list[0].size > 256, 'overzoom 应放大父级瓦片');
});

step('远郊区县多矩形层级（z13~15）命中', () => {
  const lv = levels.find((l) => l.z === 13 || l.z === 14 || l.z === 15);
  if (!lv) return; // 无该层级的简化数据包跳过
  const r = lv.rects[0];
  const list = G.resolveTiles(levelMap, lv.z, r[0], r[1]);
  ok(list.length === 1 && list[0].z === lv.z, '多矩形层级解析错误');
});

step('OMap 实例在 z7 真的创建了瓦片 img（src 指向 z8、宽 128px）', () => {
  const map = new G.OMap('map', { lat: 29.5889, lng: 106.5515, zoom: 7 }, info);
  ok(map.tileEls.size > 0, 'z7 地图实例 0 个瓦片 img');
  let bad = 0;
  map.tileEls.forEach((img) => {
    if (!/z=8&/.test(img.src) || img.style.width !== '128px') bad++;
  });
  ok(bad === 0, '瓦片 img 参数不对：' + bad + ' 个');
  map.destroy();
});

step('切换到 z12 后瓦片正确重建、无 z8 残留', () => {
  const map = new G.OMap('map', { lat: 29.5889, lng: 106.5515, zoom: 7 }, info);
  map.zoom = 12;
  map._render();
  ok(map.tileEls.size > 0, 'z12 无瓦片');
  let stale = 0;
  map.tileEls.forEach((img) => { if (/z=8&/.test(img.src) && img.style.width === '128px') stale++; });
  ok(stale === 0, '旧 z8 缩小瓦片未清理：' + stale);
  map.destroy();
});

step('视口裁剪：1680 个点位只创建视口内的 DOM', () => {
  const map = new G.OMap('map', { lat: 29.5889, lng: 106.5515, zoom: 12 }, info);
  const layer = G.adapter.createMarkerLayer(map, { s: { src: 'data:image/png;base64,x', width: 26, height: 34 } });
  layer.setGeometries(pts.map((p, i) => ({ id: 'p' + i, styleId: 's', position: { lat: p.lat, lng: p.lng } })));
  ok(layer.els.size < 200, '仍创建了 ' + layer.els.size + ' 个 marker DOM（期望 <200）');
  ok(layer.els.size > 0, '视口内点位被误裁掉');
  map.destroy();
});

step('视口裁剪：视口外的多边形不建 SVG 元素', () => {
  const map = new G.OMap('map', { lat: 29.5889, lng: 106.5515, zoom: 12 }, info);
  const layer = G.adapter.createPolygonLayer(map, { fillColor: 'rgba(0,0,0,.1)' });
  layer.setGeometries(pts.map((p, i) => ({
    id: 'g' + i, styleId: 'p',
    paths: Array.from({ length: 8 }, (_, k) => ({ lat: p.lat + Math.sin(k) * 0.0002, lng: p.lng + Math.cos(k) * 0.0002 })),
  })));
  ok(layer.els.size < 200, '仍创建了 ' + layer.els.size + ' 个多边形 DOM（期望 <200）');
  map.destroy();
});

step('marker 点击/悬停改走容器事件委托（点位仍可点、不误触发取点）', () => {
  const map = new G.OMap('map', { lat: 29.5889, lng: 106.5515, zoom: 12 }, info);
  const layer = G.adapter.createMarkerLayer(map, { s: { src: 'x', width: 10, height: 10 } });
  layer.setGeometries([{ id: 'a1', styleId: 's', position: { lat: 29.5889, lng: 106.5515 } }]);
  let clicked = null, hovered = null, stopped = false;
  layer.on('click', (e) => { clicked = e.geometry.id; });
  layer.on('hover', (e) => { hovered = e.geometry.id; });
  const el = layer.els.get('a1');
  ok(el && el.getAttribute('data-id') === 'a1', 'marker 缺 data-id');
  const fake = { target: el, relatedTarget: null, stopPropagation() { stopped = true; } };
  (map.markers._listeners.click || []).forEach((fn) => fn(fake));
  (map.markers._listeners.mouseover || []).forEach((fn) => fn(fake));
  ok(clicked === 'a1', '点击未派发到图层');
  ok(hovered === 'a1', '悬停未派发到图层');
  ok(stopped, '点击未阻止冒泡（会误触发地图取点）');
  const before = (map.markers._listeners.click || []).length;
  ok(before === 1, '容器上应只有 1 个 click 委托，实际 ' + before);
  layer.destroy();
  ok((map.markers._listeners.click || []).length === 0, 'destroy 未解绑事件委托');
  map.destroy();
});

step('readTile 已异步化（返回 Promise）', () => {
  const om = require(path.join(ROOT, 'server', 'lib', 'offlinemap.js'));
  const p = om.readTile(null, 1, 2);
  ok(p && typeof p.then === 'function', 'readTile 未返回 Promise');
});

(async () => {
  try {
    const om = require(path.join(ROOT, 'server', 'lib', 'offlinemap.js'));
    const v = await om.readTile('bad', 1, 2);
    ok(v === null, '非法坐标应返回 null');
    pass++; console.log('  ✓ readTile 非法坐标返回 null');
  } catch (e) { fail++; console.log('  ✗ readTile 非法坐标 —— ' + e.message); }
  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  if (fail) process.exit(2);
})();
