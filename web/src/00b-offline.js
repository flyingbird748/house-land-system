'use strict';
/* ============================================================
 *  offline —— 离线地图渲染器 + Geo 适配器
 *
 *  页面通过 Geo.* 操作地图，本文件提供 provider='offline' 时的实现：
 *  底图瓦片全部来自本机 /api/map/offline/tile（data/offline/chongqing/），
 *  覆盖物（点位 / 多边形 / 折线 / 信息窗）用 DOM + SVG 自绘，交互（拖拽、
 *  滚轮缩放、点击取点、视野自适应）自己实现，不依赖任何外部 JS SDK。
 *
 *  坐标系：瓦片与系统存储坐标一致，均为 GCJ-02 / WebMercator，故 toMap /
 *  fromMap 为恒等变换，切换服务商时点位不会偏移。
 *
 *  超出数据包最高层级时会用父级瓦片放大（overzoom）显示，最多放大 4 级，
 *  保证放大到街道级仍有底图，只是清晰度下降。
 * ============================================================ */
(function () {
  const TS = 256;
  const SVGNS = 'http://www.w3.org/2000/svg';
  const DEF = { lat: 29.5889, lng: 106.5515, zoom: 12 };

  function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
  function num(v, d) { const n = Number(v); return Number.isFinite(n) ? n : d; }

  function project(lng, lat, z) {
    const s = TS * Math.pow(2, z);
    const r = clamp(num(lat, 0), -85.05112878, 85.05112878) * Math.PI / 180;
    return {
      x: (num(lng, 0) + 180) / 360 * s,
      y: (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * s,
    };
  }
  function unproject(x, y, z) {
    const s = TS * Math.pow(2, z);
    const n = Math.PI - 2 * Math.PI * y / s;
    return { lng: x / s * 360 - 180, lat: 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))) };
  }
  function tileUrl(z, x, y) {
    let base = '';
    try { base = API.base || ''; } catch (e) { /* file:// 兜底 */ }
    return base + '/api/map/offline/tile?z=' + z + '&x=' + x + '&y=' + y;
  }
  function style(el, o) { Object.keys(o).forEach((k) => { el.style[k] = o[k]; }); return el; }
  function layerDiv(extra) {
    return style(document.createElement('div'), Object.assign({
      position: 'absolute', left: '0', top: '0', right: '0', bottom: '0',
      overflow: 'hidden', pointerEvents: 'none',
    }, extra || {}));
  }

  /** 瓦片是否落在该层的任一矩形内 */
  function inRects(rects, x, y) {
    for (let i = 0; i < rects.length; i++) {
      const r = rects[i];
      if (x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]) return true;
    }
    return false;
  }

  /**
   * 把屏幕瓦片格 (z,x,y) 解析成实际要加载的本地瓦片列表，每项 { z, x, y, size }。
   *  · 向下 overzoom：本层无数据时找父级瓦片放大（最多 4 级），保持原有行为；
   *  · 向上 underzoom：全览时视野层级可能低于离线包最低层级（顶级单位 fitBounds
   *    常落到 z7，而包最低 z8），此时用高 1~2 级的子瓦片缩小拼接，
   *    否则整屏一片瓦片都不会请求，表现为「瓦片长时间加载不出来」。
   * levelMap 为 z -> rects 的 Map，由地图实例构造时建好，避免每格线性查找。
   */
  function resolveTiles(levelMap, z, x, y) {
    for (let zz = z; zz >= 0 && z - zz <= 4; zz--) {
      const scale = Math.pow(2, z - zz);
      const ax = Math.floor(x / scale), ay = Math.floor(y / scale);
      const rects = levelMap.get(zz);
      if (!rects) continue;
      if (inRects(rects, ax, ay)) return [{ z: zz, x: ax, y: ay, size: TS * scale }];
    }
    for (let d = 1; d <= 2; d++) {
      const rects = levelMap.get(z + d);
      if (!rects) continue;
      const n = Math.pow(2, d), out = [];
      for (let ky = 0; ky < n; ky++) {
        for (let kx = 0; kx < n; kx++) {
          const ax = x * n + kx, ay = y * n + ky;
          if (inRects(rects, ax, ay)) out.push({ z: z + d, x: ax, y: ay, size: TS / n });
        }
      }
      if (out.length) return out;
    }
    return [];
  }

  /* ------------------------------ 地图实例 ------------------------------ */

  class OMap {
    constructor(divId, view, info) {
      this.el = document.getElementById(divId);
      if (!this.el) throw new Error('离线地图容器不存在：' + divId);
      this.info = info || {};
      this.levels = (info && info.levels) || [];
      this.levelMap = new Map(this.levels.map((l) => [Number(l.z), l.rects || []]));
      this.minZoom = Math.max(2, num(info && info.minZoom, 8) - 2);
      this.maxZoom = num(info && info.maxZoom, 16) + 2;
      const v = view || DEF;
      this.center = { lat: clamp(num(v.lat, DEF.lat), -85, 85), lng: clamp(num(v.lng, DEF.lng), -180, 180) };
      this.zoom = clamp(Math.round(num(v.zoom, DEF.zoom)), this.minZoom, this.maxZoom);
      this.tileEls = new Map();
      this.layers = [];
      this.iws = [];
      this.handlers = { click: [], viewchange: [] };
      this._drag = null;
      this._build();
      this._bind();
      this._render();
    }

    _build() {
      const el = this.el;
      if (getComputedStyle(el).position === 'static') el.style.position = 'relative';
      // 拖拽 / 滚轮 / 点击取点都绑在 root 上，所以这一层必须能接收指针事件。
      // 子层（瓦片、SVG、标注容器、信息窗容器）仍保持 pointer-events:none，
      // 只有标注点和信息窗自身设为 auto。若 root 也是 none，点击空白处会穿透到
      // 它的兄弟节点，事件不再冒泡回来 —— 表现为「只有点到标注点才能拖动和缩放」。
      this.root = layerDiv({
        background: '#e8edf2', cursor: 'grab', zIndex: '0', userSelect: 'none',
        touchAction: 'none', pointerEvents: 'auto',
      });
      this.tiles = layerDiv();
      this.svg = document.createElementNS(SVGNS, 'svg');
      style(this.svg, { position: 'absolute', left: '0', top: '0', width: '100%', height: '100%', overflow: 'visible', pointerEvents: 'none' });
      this.markers = layerDiv();
      this.iwBox = layerDiv();
      this.badge = style(document.createElement('div'), {
        position: 'absolute', right: '8px', bottom: '8px', zIndex: '5',
        background: 'rgba(255,255,255,.92)', border: '1px solid #d8e0ea', borderRadius: '6px',
        padding: '3px 8px', fontSize: '11px', color: '#46607d', pointerEvents: 'none',
        boxShadow: '0 1px 4px rgba(0,0,0,.08)',
      });
      this.badge.textContent = '离线地图 · ' + (this.info.region || '重庆市');
      this.root.appendChild(this.tiles);
      this.root.appendChild(this.svg);
      this.root.appendChild(this.markers);
      this.root.appendChild(this.iwBox);
      this.root.appendChild(this.badge);
      el.insertBefore(this.root, el.firstChild);
    }

    size() {
      return { w: this.el.clientWidth || 800, h: this.el.clientHeight || 600 };
    }
    origin() {
      const s = this.size();
      const c = project(this.center.lng, this.center.lat, this.zoom);
      return { w: s.w, h: s.h, left: c.x - s.w / 2, top: c.y - s.h / 2 };
    }
    toContainer(lat, lng) {
      const o = this.origin();
      const p = project(lng, lat, this.zoom);
      return { x: p.x - o.left, y: p.y - o.top };
    }
    fromContainer(x, y) {
      const o = this.origin();
      return unproject(o.left + x, o.top + y, this.zoom);
    }

    _renderTiles() {
      const o = this.origin();
      const x0 = Math.floor(o.left / TS), x1 = Math.floor((o.left + o.w) / TS);
      const y0 = Math.floor(o.top / TS), y1 = Math.floor((o.top + o.h) / TS);
      const used = new Set();
      for (let ty = y0; ty <= y1; ty++) {
        for (let tx = x0; tx <= x1; tx++) {
          const list = resolveTiles(this.levelMap, this.zoom, tx, ty);
          for (let i = 0; i < list.length; i++) {
            const t = list[i];
            const key = t.z + '/' + t.x + '/' + t.y;
            if (used.has(key)) continue;
            used.add(key);
            let img = this.tileEls.get(key);
            if (!img) {
              img = document.createElement('img');
              img.alt = '';
              img.draggable = false;
              img.src = tileUrl(t.z, t.x, t.y);
              style(img, { position: 'absolute', pointerEvents: 'none', userSelect: 'none' });
              this.tiles.appendChild(img);
              this.tileEls.set(key, img);
            }
            style(img, {
              left: (t.x * t.size - o.left) + 'px', top: (t.y * t.size - o.top) + 'px',
              width: t.size + 'px', height: t.size + 'px',
            });
          }
        }
      }
      this.tileEls.forEach((img, key) => {
        if (used.has(key)) return;
        img.remove();
        this.tileEls.delete(key);
      });
    }

    _render() {
      this._renderTiles();
      this.layers.forEach((l) => l._draw());
      this.iws.forEach((iw) => { if (iw._open) this._placeIw(iw); });
    }
    _viewChanged() {
      this._render();
      (this.handlers.viewchange || []).forEach((fn) => { try { fn(); } catch (e) { /* 忽略 */ } });
    }

    _eventPos(e) {
      const t = (e.touches && e.touches[0]) || (e.changedTouches && e.changedTouches[0]) || e;
      const r = this.el.getBoundingClientRect();
      return { x: t.clientX - r.left, y: t.clientY - r.top };
    }
    _bind() {
      const el = this.root;
      this._onDown = (e) => {
        if (e.type === 'mousedown' && e.button !== 0) return; // 右键 / 中键不拖动
        const p = this._eventPos(e);
        this._drag = { x: p.x, y: p.y, moved: 0 };
        el.style.cursor = 'grabbing';
      };
      this._onMove = (e) => {
        if (!this._drag) return;
        const p = this._eventPos(e);
        const dx = p.x - this._drag.x, dy = p.y - this._drag.y;
        this._drag.moved += Math.abs(dx) + Math.abs(dy);
        this._drag.x = p.x; this._drag.y = p.y;
        const o = this.origin();
        const c = unproject(o.left + o.w / 2 - dx, o.top + o.h / 2 - dy, this.zoom);
        this.center = { lat: clamp(c.lat, -85, 85), lng: clamp(c.lng, -180, 180) };
        if (e.cancelable) e.preventDefault();
        this._render();
      };
      this._onUp = (e) => {
        const d = this._drag;
        this._drag = null;
        el.style.cursor = 'grab';
        if (!d) return;
        if (d.moved > 6) { this._viewChanged(); return; }
        // 标注点 / 信息窗自己处理 click，别再派发一次「地图点击取点」
        const t = e && e.target;
        if (t && t.nodeType === 1 && (this.markers.contains(t) || this.iwBox.contains(t))) return;
        // 点击取点：marker / 信息窗上的点击已被子元素 stopPropagation
        const p = this._eventPos(e);
        const ll = this.fromContainer(p.x, p.y);
        const evt = { lat: ll.lat, lng: ll.lng, latLng: { lat: ll.lat, lng: ll.lng }, point: p };
        (this.handlers.click || []).forEach((fn) => { try { fn(evt); } catch (er) { /* 忽略 */ } });
      };
      this._onWheel = (e) => {
        e.preventDefault();
        const d = (e.deltaY || 0) > 0 ? -1 : 1;
        const p = this._eventPos(e);
        this._zoomAt(this.zoom + d, p);
      };
      this._onDbl = (e) => {
        e.preventDefault();
        this._zoomAt(this.zoom + 1, this._eventPos(e));
      };
      el.addEventListener('mousedown', this._onDown);
      window.addEventListener('mousemove', this._onMove);
      window.addEventListener('mouseup', this._onUp);
      el.addEventListener('touchstart', this._onDown, { passive: true });
      el.addEventListener('touchmove', this._onMove, { passive: false });
      el.addEventListener('touchend', this._onUp);
      el.addEventListener('wheel', this._onWheel, { passive: false });
      el.addEventListener('dblclick', this._onDbl);
    }
    _zoomAt(z, p) {
      const nz = clamp(z, this.minZoom, this.maxZoom);
      if (nz === this.zoom) return;
      const o = this.origin();
      const world = unproject(o.left + p.x, o.top + p.y, this.zoom);
      const np = project(world.lng, world.lat, nz);
      // 保持鼠标下的地理点不动：新中心 = 该点世界像素 + (容器中心 - 鼠标) 偏移
      const nc = unproject(np.x + (o.w / 2 - p.x), np.y + (o.h / 2 - p.y), nz);
      this.zoom = nz;
      this.center = { lat: clamp(nc.lat, -85, 85), lng: clamp(nc.lng, -180, 180) };
      this._viewChanged();
    }

    _placeIw(iw) {
      const p = this.toContainer(iw._lat, iw._lng);
      style(iw._el, {
        left: (p.x - (iw._el.offsetWidth || 220) / 2) + 'px',
        top: (p.y - (iw._el.offsetHeight || 60) - 14) + 'px',
      });
    }

    setCenter(lat, lng) {
      this.center = { lat: clamp(num(lat, DEF.lat), -85, 85), lng: clamp(num(lng, DEF.lng), -180, 180) };
      this._viewChanged();
    }
    setZoom(z) { this._zoomAt(Math.round(num(z, this.zoom)), { x: this.size().w / 2, y: this.size().h / 2 }); }
    fitBounds(pts, padding) {
      const list = (pts || []).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lng));
      if (!list.length) return;
      if (list.length === 1) { this.center = { lat: list[0].lat, lng: list[0].lng }; this.zoom = clamp(16, this.minZoom, this.maxZoom); this._viewChanged(); return; }
      let minLng = 180, maxLng = -180, minLat = 90, maxLat = -90;
      list.forEach((p) => { minLng = Math.min(minLng, p.lng); maxLng = Math.max(maxLng, p.lng); minLat = Math.min(minLat, p.lat); maxLat = Math.max(maxLat, p.lat); });
      const o = this.origin();
      const pad = num(padding, 70);
      const w = Math.max(80, o.w - pad * 2), h = Math.max(80, o.h - pad * 2);
      let z = this.minZoom;
      for (let zz = this.maxZoom; zz >= this.minZoom; zz--) {
        const a = project(minLng, maxLat, zz), b = project(maxLng, minLat, zz);
        if (Math.abs(b.x - a.x) <= w && Math.abs(b.y - a.y) <= h) { z = zz; break; }
      }
      this.zoom = z;
      const a = project(minLng, maxLat, z), b = project(maxLng, minLat, z);
      const c = unproject((a.x + b.x) / 2, (a.y + b.y) / 2, z);
      this.center = { lat: c.lat, lng: c.lng };
      this._viewChanged();
    }
    destroy() {
      const el = this.root;
      el.removeEventListener('mousedown', this._onDown);
      window.removeEventListener('mousemove', this._onMove);
      window.removeEventListener('mouseup', this._onUp);
      el.removeEventListener('touchstart', this._onDown);
      el.removeEventListener('touchmove', this._onMove);
      el.removeEventListener('touchend', this._onUp);
      el.removeEventListener('wheel', this._onWheel);
      el.removeEventListener('dblclick', this._onDbl);
      this.layers.forEach((l) => l.destroy());
      this.layers = [];
      this.tileEls.clear();
      this.iws = [];
      if (el.parentNode) el.parentNode.removeChild(el);
    }
  }

  /* ------------------------------ 覆盖物图层 ------------------------------ */

  function makeLayer(map, kind, initStyle) {
    const layer = {
      kind, _map: map, styles: initStyle || {}, geoms: [], handlers: {}, els: new Map(),
      on(ev, fn) { (layer.handlers[ev] = layer.handlers[ev] || []).push(fn); },
      setStyles(s) { layer.styles = s || {}; layer._draw(); },
      setGeometries(list) { layer.geoms = list || []; layer._draw(); },
      destroy() {
        if (layer._onClick) {
          map.markers.removeEventListener('click', layer._onClick);
          map.markers.removeEventListener('mouseover', layer._onHover);
        }
        layer.els.forEach((el) => { if (el.parentNode) el.parentNode.removeChild(el); });
        layer.els.clear();
        const i = map.layers.indexOf(layer);
        if (i >= 0) map.layers.splice(i, 1);
      },
      _fire(ev, id) {
        (layer.handlers[ev] || []).forEach((fn) => { try { fn({ geometry: { id } }); } catch (e) { /* 忽略 */ } });
      },
      _draw() {
        // 只绘制视口（含 80px 缓冲）内的覆盖物：顶级单位上千个点位时，
        // DOM 数量与拖拽时每帧重绘量都降一个数量级，瓦片不再被主线程饿着。
        const view = map.size();
        const vw = view.w, vh = view.h;
        const keep = new Set();
        // 新建的 marker 先塞进 fragment，最后一次插入容器（上千次 appendChild 很贵）
        const frag = (kind === 'marker' && document.createDocumentFragment)
          ? document.createDocumentFragment() : null;
        layer.geoms.forEach((g) => {
          if (!g || g.id == null) return;
          const id = String(g.id);
          if (kind === 'marker') {
            const st = layer.styles[g.styleId] || {};
            const p = map.toContainer(g.position.lat, g.position.lng);
            if (p.x < -80 || p.x > vw + 80 || p.y < -80 || p.y > vh + 80) return;
            keep.add(id);
            let el = layer.els.get(id);
            if (!el) {
              el = document.createElement('img');
              el.draggable = false;
              el.alt = '';
              el.setAttribute('data-id', id);
              style(el, { position: 'absolute', cursor: 'pointer', pointerEvents: 'auto' });
              (frag || map.markers).appendChild(el);
              layer.els.set(id, el);
            }
            if (el.getAttribute('src') !== (st.src || '')) el.src = st.src || '';
            style(el, {
              left: (p.x - num(st.anchorX, 13)) + 'px', top: (p.y - num(st.anchorY, 34)) + 'px',
              width: num(st.width, 26) + 'px', height: num(st.height, 34) + 'px',
            });
          } else {
            const pts = (g.paths || []).map((q) => map.toContainer(q.lat, q.lng));
            if (pts.length < 2) return;
            let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
            pts.forEach((q) => {
              if (q.x < minX) minX = q.x; if (q.x > maxX) maxX = q.x;
              if (q.y < minY) minY = q.y; if (q.y > maxY) maxY = q.y;
            });
            if (maxX < -80 || minX > vw + 80 || maxY < -80 || minY > vh + 80) return;
            keep.add(id);
            let el = layer.els.get(id);
            if (!el) {
              el = document.createElementNS(SVGNS, kind === 'polygon' ? 'polygon' : 'polyline');
              map.svg.appendChild(el);
              layer.els.set(id, el);
            }
            const s = layer.styles || {};
            el.setAttribute('points', pts.map((q) => q.x.toFixed(1) + ',' + q.y.toFixed(1)).join(' '));
            el.setAttribute('fill', kind === 'polygon' ? (s.fillColor || 'rgba(33,89,214,0.20)') : 'none');
            el.setAttribute('stroke', s.borderColor || '#2159d6');
            el.setAttribute('stroke-width', String(num(s.borderWidth, 2)));
            el.setAttribute('stroke-linejoin', 'round');
          }
        });
        if (frag && frag.childNodes && frag.childNodes.length) map.markers.appendChild(frag);
        layer.els.forEach((el, id) => {
          if (keep.has(id)) return;
          if (el.parentNode) el.parentNode.removeChild(el);
          layer.els.delete(id);
        });
      },
    };
    // 事件委托：上千个点位时，逐点绑 2 个监听器 + 逐个插入 DOM 会占满主线程
    // （实测顶级单位 1682 点首次渲染 2.5 秒，瓦片因此迟迟出不来）。
    // 现在只在容器上绑一次，命中 data-id 后派发给图层，行为与原来一致。
    if (kind === 'marker') {
      const targetOf = (e) => {
        const t = e && e.target;
        if (!t || t.nodeType !== 1) return null;
        const el = t.closest ? t.closest('img[data-id]')
          : (t.getAttribute && t.getAttribute('data-id') ? t : null);
        if (!el) return null;
        const id = el.getAttribute('data-id');
        return layer.els.has(id) ? el : null;
      };
      layer._onClick = (e) => {
        const el = targetOf(e);
        if (!el) return;
        e.stopPropagation();
        layer._fire('click', el.getAttribute('data-id'));
      };
      layer._onHover = (e) => {
        const el = targetOf(e);
        if (!el) return;
        if (e.relatedTarget && el.contains(e.relatedTarget)) return;
        layer._fire('hover', el.getAttribute('data-id'));
      };
      map.markers.addEventListener('click', layer._onClick);
      map.markers.addEventListener('mouseover', layer._onHover);
    }
    map.layers.push(layer);
    return layer;
  }

  /* ------------------------------ Geo 适配器 ------------------------------ */

  /** 离线模式下服务端可能仍用天地图密钥做地址解析，其坐标是 CGCS2000，需换算 */
  function svcProvider() {
    try { return (Geo.cfg && Geo.cfg.serviceProvider) || ''; } catch (e) { return ''; }
  }
  function toStored(lng, lat) {
    if (svcProvider() !== 'tianditu') return { lng, lat };
    try { return window.GeoConvert ? window.GeoConvert.wgs84ToGcj02(lng, lat) : { lng, lat }; }
    catch (e) { return { lng, lat }; }
  }
  function toService(lat, lng) {
    if (svcProvider() !== 'tianditu') return { lat, lng };
    try { return window.GeoConvert ? window.GeoConvert.gcj02ToWgs84(lng, lat) : { lat, lng }; }
    catch (e) { return { lat, lng }; }
  }

  const OfflineAdapter = {
    global: 'GeoOffline',
    noSdk: true,          // 不加载任何外部脚本
    offline: true,
    needKey: false,

    loadUrl() { return ''; },
    beforeLoad() { /* 无需前置配置 */ },
    missingKeyMsg() {
      return '本机还没有离线地图数据包。请到「系统设置 → 离线地图数据」下载或导入重庆市数据包。';
    },
    toMap(lat, lng) { return { lat, lng }; },
    fromMap(lat, lng) { return { lat, lng }; },

    createMap(divId, view) {
      let info = {};
      try { info = (Geo.cfg && Geo.cfg.offline) || {}; } catch (e) { /* 忽略 */ }
      return new OMap(divId, view, info);
    },
    setCenter(map, lat, lng) { map.setCenter(lat, lng); },
    panTo(map, lat, lng, zoom) {
      if (Number.isFinite(zoom)) map.setZoom(Math.round(zoom));
      map.setCenter(lat, lng);
    },
    setZoom(map, z) { map.setZoom(z); },
    setMapType() { return false; }, // 离线包只有矢量底图，卫星图需联网
    fitBounds(map, pts, padding) { map.fitBounds(pts, padding); },
    getCenter(map) { return { lat: map.center.lat, lng: map.center.lng }; },
    getZoom(map) { return map.zoom; },
    project(map, lat, lng) { return map.toContainer(lat, lng); },
    resize(map) { map._render(); },
    onMap(map, ev, fn) {
      const name = ev === 'viewchange' ? 'viewchange' : (ev === 'click' ? 'click' : ev);
      (map.handlers[name] = map.handlers[name] || []).push(fn);
    },
    clickLngLat(evt) {
      if (evt && Number.isFinite(evt.lat) && Number.isFinite(evt.lng)) return { lat: evt.lat, lng: evt.lng };
      return null;
    },
    destroy(map) { if (map && typeof map.destroy === 'function') map.destroy(); },

    createMarkerLayer(map, styles) { return makeLayer(map, 'marker', styles); },
    setLayerStyles(layer, styles) { layer.setStyles(styles); },
    setLayerGeoms(layer, geoms) { layer.setGeometries(geoms); },
    createPolygonLayer(map, style) { return makeLayer(map, 'polygon', style); },
    createPolylineLayer(map, style) { return makeLayer(map, 'polyline', style); },
    setPathGeoms(layer, geoms) { layer.setGeometries(geoms); },
    layerOn(layer, ev, fn) { layer.on(ev, fn); },
    destroyLayer(layer) { if (layer && typeof layer.destroy === 'function') layer.destroy(); },

    createInfoWindow(map) {
      const el = document.createElement('div');
      style(el, {
        position: 'absolute', display: 'none', zIndex: '8', pointerEvents: 'auto',
        background: '#fff', borderRadius: '8px', boxShadow: '0 4px 18px rgba(20,40,70,.22)',
        border: '1px solid #dce3ec', maxWidth: '320px',
      });
      map.iwBox.appendChild(el);
      const iw = { _el: el, _map: map, _open: false, _lat: DEF.lat, _lng: DEF.lng };
      map.iws.push(iw);
      return iw;
    },
    setIwContent(iw, html) { iw._el.innerHTML = html; },
    setIwPosition(iw, lat, lng) {
      iw._lat = lat; iw._lng = lng;
      if (iw._open) iw._map._placeIw(iw);
    },
    openIw(iw) {
      iw._el.style.display = 'block';
      iw._open = true;
      iw._map._placeIw(iw);
    },
    closeIw(iw) { iw._el.style.display = 'none'; iw._open = false; },
    destroyIw(iw) {
      this.closeIw(iw);
      if (iw._el.parentNode) iw._el.parentNode.removeChild(iw._el);
      const i = iw._map.iws.indexOf(iw);
      if (i >= 0) iw._map.iws.splice(i, 1);
    },

    async geocode(address) {
      try {
        const r = await API.getQ('/api/geo/geocode', { address });
        if (r && Number.isFinite(r.lng) && Number.isFinite(r.lat)) return toStored(r.lng, r.lat);
      } catch (e) { /* 离线环境无地址解析服务 */ }
      return null;
    },
    async reverse(lat, lng) {
      try {
        const c = toService(lat, lng);
        const r = await API.getQ('/api/geo/reverse', { lng: c.lng, lat: c.lat });
        return (r && r.address) || '';
      } catch (e) { return ''; }
    },
    async suggest(keyword, n) {
      const kw = String(keyword || '').trim();
      if (!kw) return [];
      try {
        const r = await API.getQ('/api/geo/search', { keyword: kw, limit: n || 10 });
        const items = ((r && r.items) || []).map((it) => {
          const g = toStored(it.lng, it.lat);
          return { title: it.title, address: it.address, lng: g.lng, lat: g.lat };
        });
        if (items.length) return items;
      } catch (e) { /* 走下面的退化 */ }
      const loc = await this.geocode(kw);
      return loc ? [{ title: kw, address: '', lng: loc.lng, lat: loc.lat }] : [];
    },
  };

  window.GeoOffline = { adapter: OfflineAdapter, OMap: OMap, resolveTiles, inRects };
})();
