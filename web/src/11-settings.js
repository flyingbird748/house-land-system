'use strict';
/* ============================================================
 *  settings —— 系统设置（地图服务商与密钥、默认视野）
 *  仅系统管理员可见。服务商清单与「如何注册获取 Key」的指引由后端
 *  /api/settings/map 下发（server/lib/mapconfig.js），新增服务商无需改前端。
 * ============================================================ */

Pages.settings = {
  title: '系统设置',
    render(root) {
      clear(root);
      if (!Session.isSysAdmin() && !Session.isUnitAdmin()) {
        root.appendChild(h('<div class="empty"><div class="ic">⛔</div><div>仅系统管理员或单位管理员可访问</div></div>'));
        return;
      }
      const self = this;
      const wrap = h('<div class="set-wrap"></div>');
      root.appendChild(wrap);

    let data = null;          // /api/settings/map 返回
    let cur = null;           // 当前编辑中的配置
    let dirty = false;
    let rep = null;           // /api/settings/report 返回
    let repDirty = false;
    let bkUnits = [];         // 备份范围下拉用的单位列表
    let bkVisible = null;     // 非系统管理员可备份/恢复的单位名集合

    /* ---------------- 载入 ---------------- */

    const isAdmin = Session.isSysAdmin();   // 单位管理员只看得到报告参数卡片

    async function load() {
      wrap.innerHTML = '<div class="empty">加载中…</div>';
      try {
        if (isAdmin) {
          data = await API.get('/api/settings/map');
          cur = JSON.parse(JSON.stringify(data.map));
          data.offline = data.offline || { available: false };
          cur.offline = cur.offline || { auto: true, region: 'chongqing' };
          dirty = false;
        }
        rep = await API.get('/api/settings/report').catch(() => null);
        repDirty = false;
        const ur = await API.get('/api/units').catch(() => ({}));
        bkUnits = ur.rows || [];
        bkVisible = Array.isArray(ur.visible) ? new Set(ur.visible) : null;
        render();
      } catch (e) {
        wrap.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      }
    }

    function providerOf(key) {
      return (data.providers || []).find((p) => p.key === key) || (data.providers || [])[0] || {};
    }

    /* ---------------- 渲染 ---------------- */

    function render() {
      clear(wrap);
      if (isAdmin) {
        wrap.appendChild(statusCard());
        wrap.appendChild(pickerCard());
        wrap.appendChild(offlineCard());
        wrap.appendChild(keyCard());
        wrap.appendChild(endpointCard());
        wrap.appendChild(viewCard());
        wrap.appendChild(loginBgCard());
        (data.providers || []).forEach((p) => wrap.appendChild(guideCard(p)));
      }
      if (rep) wrap.appendChild(reportCard());
      wrap.appendChild(backupCard());
      // 恢复出厂设置是整库级危险操作，仅系统管理员可见（单位管理员连卡片都不渲染）
      if (isAdmin) wrap.appendChild(clearCard());
      wrap.appendChild(footerBar());
    }

    /** 顶部：当前生效状态 */
    function statusCard() {
      const p = providerOf(cur.provider);
      const isOffline = cur.provider === 'offline';
      const hasKey = !!String((cur.keys || {})[cur.provider] || '').trim();
      const packReady = !!(data.offline && data.offline.available);
      const tag = isOffline
        ? `<span class="tag ${packReady ? 'g' : 'n'}">${packReady ? '离线数据包已就绪' : '离线数据包缺失'}</span>`
        : `<span class="tag ${hasKey ? 'g' : 'n'}">${hasKey ? '密钥已配置' : '未配置密钥'}</span>`;
      return h(`<div class="card">
        <div class="card-h"><h3>地图服务</h3><div class="spacer"></div>${tag}
        </div>
        <div class="card-b">
          <div class="set-note">
            当前生效：<b>${esc(p.name || cur.provider)}</b>（${esc(p.sdk || '')}）·
            坐标系 <b>${esc(p.coord || '-')}</b> ·
            默认视野 <span class="mono">${cur.center.lat}, ${cur.center.lng}</span>（缩放 ${cur.center.zoom}）
          </div>
          <div class="muted" style="font-size:11.5px;line-height:1.8;margin-top:6px">
            切换服务商或密钥后，<b>重新进入「地图标注 / 房产预览」</b>即可生效；
            系统内坐标统一按 GCJ-02 存储，使用天地图时会自动换算为 CGCS2000，点位不会整体偏移。
            <br>服务端在线探测：<b>${data.online === false ? '当前离线' : '在线'}</b> ·
            断网自动切换：<b>${cur.offline.auto !== false ? '已开启' : '已关闭'}</b>
            ${data.online === false && cur.offline.auto !== false && data.offline.available
    ? '<span style="color:var(--warn)">（当前地图页会自动使用离线数据）</span>' : ''}
          </div>
        </div>
      </div>`);
    }

    /** 服务商选择 */
    function pickerCard() {
      const card = h(`<div class="card">
        <div class="card-h"><h3>选择地图服务商</h3></div>
        <div class="card-b"><div class="set-grid" id="st-grid"></div></div>
      </div>`);
      const grid = $('#st-grid', card);
      (data.providers || []).forEach((p) => {
        // 注意：变量名不要用 on —— 会遮蔽全局的事件绑定函数
        const active = p.key === cur.provider;
        const hasKey = !!String((cur.keys || {})[p.key] || '').trim();
        // 「使用离线地图数据」是服务商清单里的一栏：点选即把 provider 切为 offline
        const label = p.offline ? '使用离线地图数据' : p.name;
        const pack = data.offline || {};
        const badge = p.offline
          ? `<span class="tag ${pack.available ? 'g' : 'n'}">${pack.available ? '本机已安装' : '未安装数据包'}</span>`
          : (hasKey ? '<span class="tag g">已填密钥</span>' : '<span class="tag n">未填</span>');
        const it = h(`<div class="set-prov ${active ? 'on' : ''}" data-p="${esc(p.key)}">
          <div class="hd"><span class="nm">${esc(label)}</span>${active ? '<span class="tag b">生效中</span>' : ''}${badge}</div>
          <div class="sub">${p.offline ? esc(p.name) + ' · 无需外网 / 无需密钥' : esc(p.sdk || '')}</div>
          <div class="sub">坐标系：${esc(p.coord || '-')}</div>
          <div class="sub">需要：${esc((p.needServices || []).join('、'))}</div>
        </div>`);
        on(it, 'click', () => { if (cur.provider !== p.key) { cur.provider = p.key; dirty = true; render(); } });
        grid.appendChild(it);
      });
      return card;
    }

    /** 离线地图数据包：状态、自动切换、下载 / 导入 / 导出 */
    function offlineCard() {
      const card = h(`<div class="card">
        <div class="card-h"><h3>离线地图数据（重庆市）</h3><div class="spacer"></div>
          <span class="tag" id="of-tag"></span>
        </div>
        <div class="card-b">
          <div class="set-note">
            在线地图无法加载时（外网中断、密钥失效、内网隔离），系统可改用<b>本机离线底图</b>。
            数据包只落在本机 <span class="mono">data/offline/chongqing/</span>，
            不随源码仓库或安装包分发，也不需要任何地图密钥。<b>行政区边界数据
            （districts.json）与瓦片一起下载、一起导入导出</b>，供数据看板按资产经纬度判定所属区县。
          </div>
          <div id="of-info" class="muted" style="font-size:11.5px;line-height:1.9;margin-top:8px"></div>
          <label style="display:flex;align-items:center;gap:8px;margin-top:10px;font-size:12.5px;cursor:pointer">
            <input type="checkbox" id="of-auto" autocomplete="off" style="width:15px;height:15px">
            <span><b>在线地图不可用时，自动使用离线地图数据</b>
            <span class="muted" style="font-size:11px">（关闭则完全按上方「选择地图服务商」生效）</span></span>
          </label>
          <div class="set-row" style="align-items:flex-end;gap:8px;margin-top:12px;flex-wrap:wrap">
            <div class="field" style="min-width:190px">
              <label>数据包档位</label>
              <select class="inp" id="of-profile">
                <option value="standard">标准（全市 + 主城／核心区 + 37 个区县城区，约 1.9 万片 / 130MB）</option>
                <option value="light">精简（仅全市 z8–12，约 4300 片 / 30MB）</option>
                <option value="full">精细（主城 z15、核心 z17 + 37 个区县城区，约 3.9 万片 / 280MB）</option>
              </select>
            </div>
            <button class="btn pri sm" id="of-dl">下载 / 更新数据包</button>
            <button class="btn sm" id="of-stop" disabled>停止</button>
            <button class="btn sm" id="of-export">导出 zip</button>
            <button class="btn sm" id="of-pick">导入 zip</button>
            <input type="file" id="of-file" accept=".zip,application/zip" style="display:none">
          </div>
          <div id="of-prog" class="muted" style="font-size:11.5px;line-height:1.8;margin-top:8px"></div>
          <div class="progress of-bar" style="display:none;margin-top:6px"><div class="p" style="width:0%"></div></div>
          <div class="muted" style="font-size:11px;line-height:1.8;margin-top:6px">
            底图瓦片来自国内具备测绘资质的地图服务商，仅供本机离线浏览；版权归服务商所有，请勿对外分发或商用。
            无外网的机器可在有网机器导出 zip 后在此导入。
          </div>
        </div>
      </div>`);

      const auto = $('#of-auto', card);
      auto.checked = cur.offline.auto !== false;
      on(auto, 'change', function () {
        cur.offline.auto = this.checked;
        dirty = true;
        if (self._sync) self._sync();
      });

      const infoBox = $('#of-info', card);
      const prog = $('#of-prog', card);
      const barBox = $('.of-bar', card);
      const barFill = $('.of-bar .p', card);
      let importBusy = false;
      function setBar(pct, text) {
        if (barBox && barFill) {
          if (pct == null) { barBox.style.display = 'none'; barFill.style.width = '0%'; }
          else { barBox.style.display = 'block'; barFill.style.width = Math.max(0, Math.min(100, pct)).toFixed(1) + '%'; }
        }
        if (text != null) prog.textContent = text;
      }
      const dlBtn = $('#of-dl', card);
      const stopBtn = $('#of-stop', card);

      function paintInfo() {
        const st = data.offline || { available: false };
        const info = st.info || {};
        $('#of-tag', card).className = 'tag ' + (st.available ? 'g' : 'n');
        $('#of-tag', card).textContent = st.available ? '已安装' : '未安装';
        if (!st.available) {
          infoBox.innerHTML = '本机还没有离线数据包。点「下载 / 更新数据包」在线抓取，或导入已导出的 zip。';
          return;
        }
        const levels = (info.levels || []).map((l) => 'z' + l.z + '（' + (l.area || '') + ' ' + l.count + '片）').join('、');
        infoBox.innerHTML = [
          `区域：<b>${esc(info.region || '重庆市')}</b>　瓦片：<b>${info.tiles || 0}</b> 片　大小：<b>${info.bytes ? (info.bytes / 1048576).toFixed(1) + ' MB' : '—'}</b>`,
          `层级：${esc(String(info.minZoom || ''))}–${esc(String(info.maxZoom || ''))}（${esc(levels)}）　档位：<b>${esc(info.profile || '—')}</b>`,
          `覆盖：全市概览 + 主城／核心区细节${info.districtCount ? ' + <b>' + Number(info.districtCount) + ' 个区县城区</b>（远郊区县可放大到街道级）' : ' + 各区县城区（远郊区县可放大到街道级）'}`,
          `行政区边界：<b>${info.boundary ? info.boundary.count : 37} 个区县</b>（${info.boundary && info.boundary.withBoundary ? '已含 ' + Number(info.boundary.withBoundary) + ' 个区县边界，按经纬度自动判定' : '仅中心点，最近邻兜底'}）　区划口径：<b>${esc(info.boundary ? info.boundary.listAsOf : '2026-01')}</b>`,
          `生成时间：${esc(info.generatedAt || '—')}　目录：<span class="mono">${esc(st.dir || '')}</span>`,
        ].join('<br>');
      }
      paintInfo();

      let timer = null;
      const stopPoll = () => { if (timer) { clearInterval(timer); timer = null; } };
      async function poll() {
        let p;
        try { p = await API.get('/api/map/offline/progress'); }
        catch (e) { stopPoll(); return; }
        dlBtn.disabled = !!p.running;
        stopBtn.disabled = !p.running;
        if (p.running) {
          prog.innerHTML = `下载中：<b>${p.done}</b> / ${p.total || '?'} 片（失败 ${p.failed || 0}，跳过已有 ${p.skipped || 0}）…`;
          if (!timer) timer = setInterval(poll, 1500);
          return;
        }
        stopPoll();
        try { data.offline = await API.get('/api/map/offline/status'); } catch (e) { /* 保留旧状态 */ }
        paintInfo();
        prog.innerHTML = p.error
          ? `<span style="color:var(--danger)">${esc(p.error)}</span>`
          : `<span style="color:var(--ok)">数据包已就绪，可以重新进入地图页使用。</span>`;
      }
      if (data.offline && data.offline.download && data.offline.download.running) poll();

      on(dlBtn, 'click', async () => {
        dlBtn.disabled = true;
        prog.textContent = '正在启动下载任务…';
        try {
          await API.post('/api/map/offline/download', { profile: $('#of-profile', card).value });
          poll();
        } catch (e) { prog.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; dlBtn.disabled = false; }
      });
      on(stopBtn, 'click', async () => {
        try { await API.post('/api/map/offline/stop', {}); poll(); } catch (e) { toast(e.message, 'err'); }
      });
      on($('#of-export', card), 'click', async () => {
        const btn = $('#of-export', card);
        if (btn.disabled || importBusy) return;
        btn.disabled = true;
        const label = btn.textContent;
        btn.textContent = '正在导出…';
        setBar(0, '正在准备导出离线数据包…');
        try {
          // 流式响应走 chunked 没有 Content-Length，用包内记录的字节数估算，
          // 封顶 95%，收完再跳 100%；文字始终显示真实已接收量。
          let est = 0;
          try {
            const st = await API.get('/api/map/offline/status');
            if (st && st.info && st.info.bytes) est = st.info.bytes * 1.25 + 2 * 1048576;
          } catch (e) { /* 估算失败则只显示已接收字节 */ }
          const res = await fetch(API.base + '/api/map/offline/export', {
            headers: Object.assign({ 'Content-Type': 'application/json' },
              Session.token ? { Authorization: 'Bearer ' + Session.token } : {}),
          });
          if (!res.ok) {
            let msg = '导出失败 ' + res.status;
            try { const j = await res.json(); if (j && j.error) msg = j.error; } catch (e) { /* 非 JSON 响应 */ }
            throw new Error(msg);
          }
          const chunks = [];
          let got = 0, lastPct = 0;
          const show = () => {
            const pct = est ? Math.min(95, got / est * 95) : 0;
            if (!est || pct - lastPct >= 1) {
              lastPct = pct;
              setBar(pct, `正在导出离线数据包… 已接收 ${(got / 1048576).toFixed(1)} MB`);
            }
          };
          if (res.body && res.body.getReader) {
            const reader = res.body.getReader();
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              if (part.value && part.value.length) { chunks.push(part.value); got += part.value.length; show(); }
            }
          } else {
            const b = await res.blob();
            chunks.push(b);
            got = b.size;
            show();
          }
          const url = URL.createObjectURL(new Blob(chunks, { type: 'application/zip' }));
          const a = document.createElement('a');
          a.href = url;
          a.download = 'offline-map-chongqing.zip';
          document.body.appendChild(a);
          a.click();
          a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 10000);
          setBar(100);
          prog.innerHTML = `<span style="color:var(--ok)">导出完成：${(got / 1048576).toFixed(1)} MB</span>`;
          toast('离线数据包已导出', 'ok');
        } catch (e) {
          setBar(null);
          prog.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
          toast(e.message, 'err');
        } finally {
          btn.disabled = false;
          btn.textContent = label;
        }
      });
      on($('#of-pick', card), 'click', () => { $('#of-file', card).click(); });
      on($('#of-file', card), 'change', async function () {
        const f = this.files && this.files[0];
        if (!f || importBusy) return;
        importBusy = true;
        const pickBtn = $('#of-pick', card);
        const expBtn = $('#of-export', card);
        if (pickBtn) pickBtn.disabled = true;
        if (expBtn) expBtn.disabled = true;
        setBar(0, '正在上传离线数据包…');
        let timer = null;
        try {
          // 分块读取 + 原始字节上传：不再把 150MB+ 整包读进内存再转 base64
          const CHUNK = 8 * 1024 * 1024;
          const begin = await API.post('/api/map/offline/import/begin', { total: f.size });
          const id = begin.id;
          for (let off = 0; off < f.size; off += CHUNK) {
            const part = f.slice(off, Math.min(off + CHUNK, f.size));
            const bytes = new Uint8Array(await part.arrayBuffer());
            let bin = '';
            const CH = 0x8000;
            for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
            await API.post('/api/map/offline/import/chunk', { id, index: Math.floor(off / CHUNK), content: btoa(bin) });
            const done = off + bytes.length;
            setBar(Math.min(60, done / f.size * 60),
              `正在上传离线数据包… ${(done / 1048576).toFixed(1)} / ${(f.size / 1048576).toFixed(1)} MB`);
          }
          await API.post('/api/map/offline/import/finish', { id });
          setBar(60, '正在校验并写入瓦片…');
          await new Promise((resolve) => {
            timer = setInterval(async () => {
              let st;
              try { st = await API.get('/api/map/offline/import/progress'); }
              catch (e) { return; }
              if (!st) return;
              if (st.count) {
                setBar(60 + Math.min(39, st.processed / st.count * 39),
                  `正在校验并写入瓦片… ${st.processed} / ${st.count}`);
              }
              if (!st.running) {
                clearInterval(timer); timer = null;
                if (st.phase === 'done') {
                  data.offline = await API.get('/api/map/offline/status');
                  paintInfo();
                  setBar(100);
                  prog.innerHTML = `<span style="color:var(--ok)">导入完成：${st.tiles} 片瓦片 / ${(st.bytes / 1048576).toFixed(1)} MB</span>`;
                  toast('离线地图数据包已导入', 'ok');
                } else {
                  setBar(null);
                  prog.innerHTML = `<span style="color:var(--danger)">${esc(st.error || '导入失败')}</span>`;
                  toast(st.error || '导入失败', 'err');
                }
                resolve();
              }
            }, 600);
          });
        } catch (e) {
          if (timer) clearInterval(timer);
          setBar(null);
          prog.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
          toast(e.message, 'err');
        } finally {
          importBusy = false;
          if (pickBtn) pickBtn.disabled = false;
          if (expBtn) expBtn.disabled = false;
          this.value = '';
        }
      });

      return card;
    }

    /** 密钥配置 + 连通性测试 */
    function keyCard() {
      const p = providerOf(cur.provider);
      if (p.offline) {
        const c = h(`<div class="card">
          <div class="card-h"><h3>密钥配置 · ${esc(p.name)}</h3></div>
          <div class="card-b">
            <div class="set-note">离线地图<b>不需要任何密钥</b>，底图全部来自本机数据包。
              点击下方按钮可检查数据包是否完整可用。</div>
            <div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">
              <button class="btn sm" id="of-test">检查离线数据包</button>
              <span class="muted" id="of-test-r" style="font-size:11.5px"></span>
            </div>
          </div>
        </div>`);
        on($('#of-test', c), 'click', async () => {
          const box = $('#of-test-r', c);
          box.textContent = '正在检查…';
          try {
            const r = await API.post('/api/settings/map/test', { provider: 'offline' });
            box.innerHTML = `<span style="color:${r.ok ? 'var(--ok)' : 'var(--danger)'}">${esc(r.msg)}</span>`;
          } catch (e) { box.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
        });
        return c;
      }
      const key = String((cur.keys || {})[cur.provider] || '');
      const card = h(`<div class="card">
        <div class="card-h"><h3>密钥配置 · ${esc(p.name || '')}</h3></div>
        <div class="card-b">
          <div class="field">
            <label>${esc(p.keyLabel || '密钥')}</label>
            <input class="inp mono" id="st-key" placeholder="${esc(p.keyPlaceholder || '')}" value="${esc(key)}" spellcheck="false">
            <div class="muted" style="font-size:11.5px;margin-top:6px">
              ${p.needKey !== false ? '该服务商必须填写密钥才能加载地图。' : '留空时：内置预览环境会自动使用免密钥代理；正式部署建议填写自己的 Key。'}
            </div>
          </div>
          <div style="display:flex;gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">
            <button class="btn sm" id="st-test">测试连接</button>
            <a class="btn sm" id="st-console" href="${esc(p.consoleUrl || '#')}" target="_blank" rel="noreferrer">打开控制台申请密钥</a>
            <a class="btn sm" id="st-doc" href="${esc(p.docUrl || '#')}" target="_blank" rel="noreferrer">开发文档</a>
            <span class="muted" id="st-test-r" style="font-size:11.5px"></span>
          </div>
        </div>
      </div>`);

      on($('#st-key', card), 'input', function () {
        cur.keys[cur.provider] = this.value.trim();
        dirty = true;
        $('#st-test-r', card).textContent = '';
        if (self._sync) self._sync();
      });

      on($('#st-test', card), 'click', async () => {
        const box = $('#st-test-r', card);
        box.textContent = '正在测试…';
        try {
          const v = String(cur.keys[cur.provider] || '').trim();
          if (!v) {
            // 未填时测「已保存的」那一份，帮助确认服务端是否已配好
            const r = await API.post('/api/settings/map/test', { provider: cur.provider });
            box.innerHTML = `<span style="color:${r.ok ? 'var(--ok)' : 'var(--warn)'}">${esc(r.msg)}</span>`;
            return;
          }
          const r = await API.post('/api/settings/map/test', { provider: cur.provider, key: v });
          box.innerHTML = `<span style="color:${r.ok ? 'var(--ok)' : 'var(--danger)'}">${esc(r.msg)}</span>`;
        } catch (e) {
          box.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
        }
      });
      return card;
    }

    /** 地图服务接口地址（JS SDK 地址 + 服务端数据接口地址），仅系统管理员可改 */
    function endpointCard() {
      const card = h(`<div class="card">
        <div class="card-h"><h3>地图服务接口地址</h3><div class="spacer"></div>
          <button class="btn sm" id="st-ep-reset">全部恢复默认</button>
        </div>
        <div class="card-b">
          <div class="set-note">
            此处为各地图服务商的<b>接口地址</b>（JS SDK 加载地址 + 服务端数据接口地址）。
            默认指向官方地址；当你的网络环境需要通过<b>自建网关 / 反向代理</b>访问地图服务时，可在此修改。
            <b>留空保存即恢复默认。</b>
          </div>
          <div id="st-ep-list"></div>
        </div>
      </div>`);
      const list = $('#st-ep-list', card);
      // 离线地图没有外部 SDK / 数据接口，不显示接口地址配置块
      (data.providers || []).filter((p) => !p.offline).forEach((p) => {
        const d = (data.defaultEndpoints && data.defaultEndpoints[p.key]) || {};
        const ce = (cur.endpoints && cur.endpoints[p.key]) || {};
        const sdk = ce.sdkBase != null ? ce.sdkBase : (d.sdkBase || '');
        const api = ce.apiBase != null ? ce.apiBase : (d.apiBase || '');
        const block = h(`<div style="border:1px solid #e6e9ef;border-radius:10px;padding:12px;margin-top:12px">
          <div style="font-weight:600;margin-bottom:8px">${esc(p.name)} <span class="muted" style="font-weight:400">（${esc(p.sdk || '')}）</span></div>
          <div style="background:#f6f9ff;border:1px dashed #bcd0f5;border-radius:8px;padding:8px 10px;margin-bottom:10px;font-size:12px;line-height:1.7">
            <div class="muted" style="margin-bottom:4px">官方默认接口地址（默认即官方地址，无需修改；仅内网需经自建网关 / 反向代理访问时才改下方输入框）：</div>
            <div>JS SDK 地址：<span class="mono">${esc(d.sdkBase || '—')}</span></div>
            <div>数据接口地址：<span class="mono">${esc(d.apiBase || '—')}</span></div>
          </div>
          <div class="field" style="margin-bottom:10px"><label>JS SDK 地址（自定义，留空 = 使用默认）</label>
            <input class="inp mono" data-ep="${esc(p.key)}" data-kind="sdkBase" value="${esc(sdk)}" placeholder="${esc(d.sdkBase || '')}" spellcheck="false">
            <div class="muted" style="font-size:11px;margin-top:4px">默认：${esc(d.sdkBase || '')}</div>
          </div>
          <div class="field"><label>数据接口地址（自定义，留空 = 使用默认）</label>
            <input class="inp mono" data-ep="${esc(p.key)}" data-kind="apiBase" value="${esc(api)}" placeholder="${esc(d.apiBase || '')}" spellcheck="false">
            <div class="muted" style="font-size:11px;margin-top:4px">默认：${esc(d.apiBase || '')}</div>
          </div>
        </div>`);
        list.appendChild(block);
      });
      list.querySelectorAll('input[data-ep]').forEach((inp) => {
        on(inp, 'input', function () {
          const k = this.getAttribute('data-ep');
          const kind = this.getAttribute('data-kind');
          cur.endpoints = cur.endpoints || {};
          cur.endpoints[k] = cur.endpoints[k] || {};
          cur.endpoints[k][kind] = this.value.trim();
          dirty = true;
          if (self._sync) self._sync();
        });
      });
      on($('#st-ep-reset', card), 'click', () => {
        cur.endpoints = JSON.parse(JSON.stringify(data.defaultEndpoints || {}));
        dirty = true;
        render();
        toast('已恢复默认接口地址（记得点「保存」）', 'ok');
      });
      return card;
    }

    /** 默认视野 */
    function viewCard() {
      const d = data.defaultCenter || { lat: 29.5889, lng: 106.5515, zoom: 12 };
      const card = h(`<div class="card">
        <div class="card-h"><h3>默认视野</h3><div class="spacer"></div>
          <button class="btn sm" id="st-view-reset">恢复默认</button>
        </div>
        <div class="card-b">
          <div class="set-row">
            <div class="field" style="flex:1"><label>中心纬度</label><input class="inp mono" id="st-lat" value="${cur.center.lat}"></div>
            <div class="field" style="flex:1"><label>中心经度</label><input class="inp mono" id="st-lng" value="${cur.center.lng}"></div>
            <div class="field" style="flex:1"><label>缩放级别</label><input class="inp mono" id="st-zoom" value="${cur.center.zoom}"></div>
          </div>
          <div class="muted" style="font-size:11.5px;margin-top:6px">
            打开地图且没有已标注点位时，会定位到这里。默认：重庆市江北区（${d.lat}, ${d.lng}，缩放 ${d.zoom}）。
          </div>
        </div>
      </div>`);
      const bind = (id, k, isInt) => on($('#' + id, card), 'change', function () {
        const n = Number(this.value);
        if (!Number.isFinite(n)) { this.value = cur.center[k]; return; }
        cur.center[k] = isInt ? Math.round(n) : n;
        dirty = true;
        if (self._sync) self._sync();
      });
      bind('st-lat', 'lat', false);
      bind('st-lng', 'lng', false);
      bind('st-zoom', 'zoom', true);
      on($('#st-view-reset', card), 'click', () => {
        cur.center = Object.assign({}, data.defaultCenter || { lat: 29.5889, lng: 106.5515, zoom: 12 });
        dirty = true;
        render();
        toast('已恢复默认视野（记得点「保存」）', 'ok');
      });
      return card;
    }

    /** 报告参数：系统管理员看各单位汇总并代录，单位管理员编辑本单位 */
    function reportCard() {
      return rep.mode === 'summary' ? summaryCard() : unitCard();
    }

    /** 系统管理员：各单位参数汇总（可代各单位录入 / 删除残留条目） */
    function summaryCard() {
      if (!rep.removed) rep.removed = [];
      // 只看前端会话角色：后端若是尚未重启的旧进程（canEdit:false），也不能把这里锁成不可编辑
      const editable = isAdmin;
      const head = (rep.params || []).map((p) =>
        `<th style="text-align:right;white-space:nowrap">${esc(p.short || p.label)}${p.unit ? '（' + esc(p.unit) + '）' : ''}</th>`).join('');
      const rows = (rep.rows || []).map((u, i) => {
        const pad = '\u3000'.repeat(Math.min(u.depth || 0, 5));
        // 顶级汇总单位：参数由全部下级自动汇总，只读显示，不接受手工录入
        const ro = !!u.auto;
        const cells = (rep.params || []).map((p) => {
          const v = u.values[p.key];
          const txt = (v === '' || v === undefined || v === null) ? '' : String(v);
          return (editable && !ro)
            ? `<td><input class="inp mono" data-row="${i}" data-rp="${esc(p.key)}" value="${esc(txt)}" placeholder="留空" style="width:100%;min-width:78px;text-align:right;padding:3px 6px;font-size:12px" ${p.key === 'asOf' ? '' : 'inputmode="numeric"'}></td>`
            : `<td class="mono" style="text-align:right">${txt === '' ? '<span class="muted">\u2014</span>' : esc(txt)}</td>`;
        }).join('');
        const tail = ro
          ? ' <span class="muted" style="font-size:11px">（上级单位，自动汇总下级 · 不可修改）</span>'
          : (u.virtual ? ' <span class="muted" style="font-size:11px">（台账单位，未登记）</span>' : '');
        const op = (editable && !ro)
          ? `<td style="text-align:right;white-space:nowrap">${u.orphan ? `<button class="btn danger sm" data-del="${esc(u.key)}">删除</button>` : '<span class="muted" style="font-size:11px">\u2014</span>'}</td>`
          : (ro ? '<td></td>' : '');
        return `<tr${ro ? ' style="background:#f2f7ff"' : ''}><td>${pad}${esc(u.name)}${tail}</td>${cells}${op}</tr>`;
      }).join('');
      const tCells = (rep.params || []).map((p) => {
        const t = rep.totals[p.key];
        const txt = (t === null || t === undefined || t === '')
          ? '<span class="muted">未设置</span>' : `<b>${esc(String(t))}</b>`;
        return `<td class="mono" style="text-align:right" id="rp-total-${esc(p.key)}">${txt}</td>`;
      }).join('');
      const card = h(`<div class="card">
        <div class="card-h"><h3>分析报告参数（汇总）</h3><div class="spacer"></div>
          <button class="btn pri sm" data-rp-save>保存设置</button>
          <span class="muted" style="font-size:11.5px">系统管理员可代各单位录入</span>
        </div>
        <div class="card-b">
          <div class="set-note">
            报告里的「编制干部职工人数 / 现有干部职工人数 / 内设科室数 / 税务所数」在资产台账中并不存在，
            由<b>各单位</b>按人事口径自行维护，<b>系统管理员也可在此直接代为录入 / 修改</b>；
            下方是<b>各单位数值相加的汇总</b>（截止日期取各单位中最晚的一个）。
            某参数各单位都未填写时显示「未设置」，报告会按兜底规则自动推算
            （规则见首页「分析报告 → 替代规则」）。
            修改后点卡片右上角或页面底部的「保存设置」生效；「台账单位，未登记」且带删除按钮的行是历史残留的空条目，删除不影响资产台账与单位树。
            <b>上级单位（如国家税务总局重庆市税务局）一行由系统自动汇总其全部下级的数据，为只读、不可修改</b>，也不重复计入下方合计。
          </div>
          <div class="tbl-wrap" style="margin-top:10px">
            <table class="tbl">
              <thead><tr><th style="min-width:200px">单位</th>${head}${editable ? '<th style="text-align:right">操作</th>' : ''}</tr></thead>
              <tbody>
                ${rows || '<tr><td colspan="99" class="muted">尚未建立单位</td></tr>'}
                <tr style="background:#f8fafd"><td><b>合计</b>（<span id="rp-setcount">${rep.setCount || 0} / ${rep.unitCount || 0}</span> 个单位已填）</td>${tCells}${editable ? '<td></td>' : ''}</tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>`);
      if (!editable) return card;

      on($('[data-rp-save]', card), 'click', async () => {
        if (!repDirty && !(rep.removed || []).length) { toast('没有需要保存的修改', 'ok'); return; }
        try {
          await saveReport();
          toast('已保存', 'ok');
          render();
        } catch (e) { toast(e.message, 'err'); }
      });

      /** 输入时只重算合计，不整体 render，避免输入框失焦 */
      function recalc() {
        const totals = {};
        (rep.params || []).forEach((p) => { totals[p.key] = p.key === 'asOf' ? '' : null; });
        let setCount = 0;
        (rep.rows || []).forEach((u) => {
          // 顶级汇总单位的值 = 下级之和，合计不能再把它算一遍（与后端 summary 同口径）
          if (u.auto) return;
          let own = false;
          (rep.params || []).forEach((p) => {
            const raw = (u.values || {})[p.key];
            const v = raw === undefined || raw === null ? '' : String(raw).trim();
            if (v === '') return;
            own = true;
            if (p.key === 'asOf') {
              if (!totals.asOf || v > totals.asOf) totals.asOf = v;
              return;
            }
            const n = Number(v);
            if (Number.isFinite(n) && n >= 0) totals[p.key] = (totals[p.key] || 0) + Math.round(n);
          });
          if (own) setCount++;
        });
        (rep.params || []).forEach((p) => {
          const cell = $('#rp-total-' + p.key, card);
          if (!cell) return;
          const t = totals[p.key];
          cell.innerHTML = (t === null || t === undefined || t === '')
            ? '<span class="muted">未设置</span>' : `<b>${esc(String(t))}</b>`;
        });
        const cnt = $('#rp-setcount', card);
        const totalRows = (rep.rows || []).filter((u) => !u.auto).length;
        if (cnt) cnt.textContent = setCount + ' / ' + totalRows;
      }

      card.querySelectorAll('[data-rp]').forEach((inp) => {
        on(inp, 'input', function () {
          const i = Number(this.getAttribute('data-row'));
          const k = this.getAttribute('data-rp');
          if (!rep.rows[i]) return;
          rep.rows[i].values[k] = this.value.trim();
          repDirty = true;
          if (self._sync) self._sync();
          recalc();
        });
      });
      card.querySelectorAll('[data-del]').forEach((btn) => {
        on(btn, 'click', () => {
          const key = btn.getAttribute('data-del');
          const u = (rep.rows || []).find((x) => x.key === key);
          if (!u) return;
          modal({
            title: '删除未登记单位条目',
            body: `<div>确定删除 <b>${esc(u.name)}</b> 这条残留条目吗？<br><span class="muted">只清除此处的报告参数记录，不影响资产台账与单位树。</span></div>`,
            maskClose: false,
            buttons: [
              { text: '取消', onClick: (c) => { c(); } },
              {
                text: '删除', cls: 'danger', onClick: (c) => {
                  rep.removed.push(key);
                  rep.rows = (rep.rows || []).filter((x) => x.key !== key);
                  repDirty = true;
                  if (self._sync) self._sync();
                  c();
                  render();
                },
              },
            ],
          });
        });
      });
      recalc();
      return card;
    }

    /** 单位管理员：维护本单位参数 */
    function unitCard() {
      const ro = !!rep.readOnly;
      const card = h(`<div class="card">
        <div class="card-h"><h3>分析报告参数 · ${esc(rep.unitName || '本单位')}</h3><div class="spacer"></div>
          <span class="muted" style="font-size:11.5px">${ro ? '上级单位，自动汇总下级 · 不可修改' : '仅本单位可见；留空时由报告引擎自动推算'}</span>
        </div>
        <div class="card-b">
          <div class="set-note">
            ${ro
              ? '该单位是<b>上级汇总单位</b>，参数由系统自动汇总其<b>全部下级单位</b>的数据（截止日期取最晚），<b>不可手工修改</b>。如需调整，请到各下级单位维护对应参数。'
              : `这里填的是<b>本单位</b>的口径数据（编制人数、现有干部职工、内设科室、税务所、报告截止日期）。
                 系统管理员在系统设置里看到的是各单位数值的<b>汇总</b>，也可代为录入；留空的项不影响汇总，
                 只是本单位该参数不参与相加（全部单位都留空时报告按兜底规则推算）。`}
          </div>
          <div class="set-row" style="flex-wrap:wrap;gap:10px 14px;margin-top:10px" id="rp-row"></div>
        </div>
      </div>`);
      const row = $('#rp-row', card);
      (rep.params || []).forEach((p) => {
        const v = rep.values[p.key];
        const empty = v === '' || v === undefined || v === null;
        const f = h(`<div class="field" style="min-width:200px;flex:1">
          <label>${esc(p.label)}${p.unit ? '（' + esc(p.unit) + '）' : ''}</label>
          ${ro
            ? `<div class="inp mono" style="text-align:right;background:#f2f7ff">${empty ? '<span class="muted">—</span>' : esc(String(v))}</div>`
            : `<input class="inp mono" data-rp="${esc(p.key)}" value="${empty ? '' : esc(String(v))}"
                 placeholder="留空自动推算" ${p.key === 'asOf' ? '' : 'inputmode="numeric"'}>`}
          <div class="muted" style="font-size:11px;line-height:1.7;margin-top:5px">
            ${esc(p.hint || '')}<br>兜底：${esc(p.fallback || '')}
          </div>
        </div>`);
        if (!ro) {
          // 用 input 而非 change：自动填充/粘贴只触发 input，change 要等失焦且不一定触发
          on($('[data-rp]', f), 'input', function () {
            rep.values[p.key] = this.value.trim();
            repDirty = true;
            if (self._sync) self._sync();
          });
        }
        row.appendChild(f);
      });
      return card;
    }

    /** 注册获取 Key 的详细指引 */
    function guideCard(p) {
      const expanded = false; // 密钥指引默认全部收起，需要时点「展开」
      const steps = (p.steps || []).map((s, i) => `
        <div class="set-step">
          <div class="n">${i + 1}</div>
          <div class="b">
            <div class="t">${esc(s.t)}</div>
            <div class="d">${esc(s.d)}</div>
            ${s.url ? `<a class="lnk" href="${esc(s.url)}" target="_blank" rel="noreferrer">${esc(s.url)}</a>` : ''}
          </div>
        </div>`).join('');
      const notes = (p.notes || []).map((n) => `<li>${esc(n)}</li>`).join('');
      const title = p.offline ? esc(p.name) + ' · 使用说明' : '如何获取 ' + esc(p.name) + ' 的密钥';
      const lead = p.offline
        ? '离线底图不依赖外网，也不需要密钥；按以下步骤准备数据包并在上方选择「使用离线地图数据」即可。'
        : '以下步骤在天地图 / 腾讯位置服务官网完成，申请到的密钥粘贴到上方「密钥配置」里即可。';
      const card = h(`<div class="card">
        <div class="card-h">
          <h3>${title}</h3>
          <div class="spacer"></div>
          <button class="btn sm" data-tg="${esc(p.key)}">${expanded ? '收起' : '展开'}</button>
        </div>
        <div class="card-b" id="gd-${esc(p.key)}" style="${expanded ? '' : 'display:none'}">
          <div class="set-note">${lead}</div>
          <div class="set-steps">${steps}</div>
          ${notes ? `<div class="set-note warn" style="margin-top:10px"><b>注意事项</b><ul style="margin:6px 0 0 18px;padding:0">${notes}</ul></div>` : ''}
        </div>
      </div>`);
      on($('[data-tg]', card), 'click', function () {
        const box = $('#gd-' + p.key, card);
        const shown = box.style.display !== 'none';
        box.style.display = shown ? 'none' : '';
        this.textContent = shown ? '展开' : '收起';
      });
      return card;
    }

    /** 数据备份与恢复：单位管理员仅限本单位及下级单位，越权备份整包拒绝 */
    /** 登录界面背景：系统管理员上传 / 预览 / 恢复默认 */
    function loginBgCard() {
      const card = h(`<div class="card">
        <div class="card-h"><h3>登录界面背景图片</h3><div class="spacer"></div>
          <span class="tag n" id="lb-tag">读取中…</span></div>
        <div class="card-b">
          <div class="lb-row">
            <div class="lb-prev"><img id="lb-img" alt="登录背景预览"></div>
            <div class="lb-side">
              <div class="muted" id="lb-info">正在读取当前背景…</div>
              <div class="lb-btns">
                <button class="btn pri sm" id="lb-pick">选择图片并上传</button>
                <button class="btn sm" id="lb-reset">恢复默认背景</button>
                <input type="file" id="lb-file" accept="image/jpeg,image/png,image/webp,image/gif" style="display:none">
              </div>
              <div class="set-note" style="margin-top:12px">
                支持 JPG / PNG / WebP / GIF，单张不超过 5MB，建议横图 ≥1600×900。
                更换后重新打开登录页即可生效。图片保存在安装目录 <span class="mono">data/</span> 下，
                <b>不随系统备份迁移</b>（复制整个安装目录时会一并带上）。
              </div>
              <div id="lb-msg" class="muted" style="margin-top:8px"></div>
            </div>
          </div>
        </div>
      </div>`);
      const tag = $('#lb-tag', card), img = $('#lb-img', card);
      const info = $('#lb-info', card), msg = $('#lb-msg', card), file = $('#lb-file', card);
      const resetBtn = $('#lb-reset', card);
      function paint(st, bump) {
        const custom = !!(st && st.custom);
        tag.className = 'tag ' + (custom ? 'g' : 'n');
        tag.textContent = custom ? '自定义背景' : '系统默认背景';
        const i = st && st.info;
        info.innerHTML = custom
          ? `当前：${esc(i.name || '自定义图片')} ｜ ${esc(((i.size || 0) / 1024 / 1024).toFixed(2))} MB ｜ ${esc(String(i.updatedAt || '').slice(0, 19).replace('T', ' '))}`
          : '当前使用系统内置背景图片。';
        img.src = ((API && API.base) || '') + '/api/login-bg?v=' + (bump || '0');
        resetBtn.disabled = !custom;
      }
      async function refresh() {
        try { paint(await API.get('/api/settings/login-bg'), String(Date.now())); }
        catch (e) { info.textContent = e.message; }
      }
      on($('#lb-pick', card), 'click', () => { file.click(); });
      on(file, 'change', async function () {
        const f = this.files && this.files[0];
        if (!f) return;
        if (f.size > 5 * 1024 * 1024) {
          msg.innerHTML = `<span style="color:var(--danger)">图片不能超过 5MB</span>`;
          this.value = ''; return;
        }
        msg.textContent = '正在上传…';
        try {
          const bytes = new Uint8Array(await f.arrayBuffer());
          let bin = ''; const CH = 0x8000;
          for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
          const r = await API.post('/api/settings/login-bg', { content: btoa(bin), name: f.name });
          paint({ custom: true, info: r.info }, String(Date.now()));
          msg.innerHTML = '<span style="color:var(--ok)">已更换，重新打开登录页即可看到新背景</span>';
          toast('登录背景已更新', 'ok');
        } catch (e) {
          msg.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
        }
        this.value = '';
      });
      on(resetBtn, 'click', async () => {
        const yes = await confirmDlg('确定删除自定义背景、恢复系统默认图片吗？', '恢复默认');
        if (!yes) return;
        try {
          await API.del('/api/settings/login-bg');
          paint({ custom: false, info: null }, String(Date.now()));
          msg.innerHTML = '<span style="color:var(--ok)">已恢复系统默认背景</span>';
          toast('已恢复默认背景', 'ok');
        } catch (e) { msg.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`; }
      });
      refresh();
      return card;
    }

    function backupCard() {
      const card = h(`<div class="card">
        <div class="card-h"><h3>数据备份与恢复</h3><div class="spacer"></div>
          <span class="muted" style="font-size:11.5px">${isAdmin ? '按单位范围备份 · 可整库' : '仅本单位及下级单位'}</span>
        </div>
        <div class="card-b">
          <div class="set-note">
            备份内容为：<b>资产台账</b>（含地图标注的坐标与轮廓）、<b>单位信息</b>、<b>用户信息与密码</b>、
            <b>分析报告参数</b>${isAdmin ? '、<b>地图服务配置</b>' : ''}；<b>房产图片及元信息</b>由下方选项决定是否包含。
            <br>${isAdmin
    ? '系统管理员可备份<b>任意单位</b>或<b>整库</b>；'
    : '<b>单位管理员只能备份本单位及全部下级单位</b>；'}选中上级单位时自动带上它的全部下级。
            ${isAdmin ? '' : '<br><b>备份与恢复仅限本单位及下级单位，不会影响其他单位的数据</b>；备份文件若含范围外数据，将<b>整包拒绝</b>、不写入任何内容。'}
            下载的是<b>单个 .zip 备份包</b>：选「含房产图片」时图片文件一并写入，恢复时自动写回，无需手工拷贝 <span class="mono">data/images/</span>；
            选「不含房产图片」时只备份业务数据，包体更小，恢复时<b>不会改动本机现有图片</b>。
            旧版 <span class="mono">.json</span> 备份仍可恢复（其中不含图片文件）。
          </div>

          <div class="set-row" style="align-items:flex-end;gap:10px;margin-top:12px;flex-wrap:wrap">
            <div class="field" style="min-width:220px;flex:1">
              <label>备份范围</label>
              <select class="inp" id="bk-unit"></select>
            </div>
            <div class="field" style="min-width:210px;flex:1">
              <label>备份内容</label>
              <select class="inp" id="bk-images">
                <option value="1">含房产图片（完整备份）</option>
                <option value="0">不含房产图片（仅业务数据）</option>
              </select>
            </div>
            <button class="btn pri sm" id="bk-dl">下载备份文件</button>
          </div>
          <div class="muted" id="bk-dl-prog" style="font-size:11.5px;line-height:1.8;margin-top:8px"></div>
          <div class="progress bk-dl-bar" style="display:none;margin-top:6px"><div class="p" style="width:0%"></div></div>

          <div class="set-note" style="margin-top:14px">
            <b>恢复</b>：选中备份文件（.zip 或旧版 .json）后点「开始恢复」；含图片的备份会把<b>图片文件同步写回</b>，
            不含图片的备份只恢复业务数据、<b>不动本机现有图片</b>。
            <br>· <b>合并</b>（推荐）：按编号覆盖写入，范围内现有而备份里没有的数据<b>保留</b>；
            <br>· <b>覆盖</b>：先清空范围内现有的资产 / 图片（含磁盘文件）/ 用户 / 报告参数再写入（<b>单位只更新不删除</b>）；若备份不含图片，则保留本机现有图片文件。
            <br>恢复后用户可用备份时的<b>原密码</b>登录。${isAdmin
    ? '非系统管理员只能恢复本单位及下级单位的数据。'
    : '<b>单位管理员只能恢复本单位及下级单位的数据，其它单位的数据一律整包拒绝，不会被写入或删除。</b>'}
          </div>
          <div class="set-row" style="align-items:flex-end;gap:10px;margin-top:10px;flex-wrap:wrap">
            <input type="file" id="bk-file" accept=".zip,.json,application/zip,application/json" style="display:none">
            <button class="btn sm" id="bk-pick">选择备份文件</button>
            <div class="field" style="min-width:230px">
              <label>恢复方式</label>
              <select class="inp" id="bk-mode">
                <option value="merge">合并（保留现有数据，按编号覆盖）</option>
                <option value="replace">覆盖（先清空范围内现有数据）</option>
              </select>
            </div>
            <button class="btn sm" id="bk-run" disabled>开始恢复</button>
          </div>
          <div class="muted" id="bk-info" style="font-size:11.5px;line-height:1.8;margin-top:8px">尚未选择备份文件</div>
          <div class="progress bk-run-bar" style="display:none;margin-top:6px"><div class="p" style="width:0%"></div></div>
        </div>
      </div>`);

      const sel = $('#bk-unit', card);
      const info = $('#bk-info', card);
      const runBtn = $('#bk-run', card);
      let pkgContent = '';
      let preview = null;
      let restoreId = '';
      const dlProg = $('#bk-dl-prog', card);
      const dlBar = $('.bk-dl-bar', card);
      const dlFill = $('.bk-dl-bar .p', card);
      const runBar = $('.bk-run-bar', card);
      const runFill = $('.bk-run-bar .p', card);
      const setDlBar = (pct, text) => {
        if (pct == null) { dlBar.style.display = 'none'; dlFill.style.width = '0%'; }
        else { dlBar.style.display = 'block'; dlFill.style.width = Math.max(0, Math.min(100, pct)).toFixed(1) + '%'; }
        if (text != null) dlProg.innerHTML = text;
      };
      const setRunBar = (pct, text) => {
        if (pct == null) { runBar.style.display = 'none'; runFill.style.width = '0%'; }
        else { runBar.style.display = 'block'; runFill.style.width = Math.max(0, Math.min(100, pct)).toFixed(1) + '%'; }
        if (text != null) info.innerHTML = text;
      };

      const fillUnits = () => {
        clear(sel);
        if (isAdmin) sel.appendChild(h('<option value="__all__">全部单位（整库）</option>'));
        // 单位管理员下拉只列本单位及下级，选不到别的单位（后端 resolveScope 还会再挡一次）
        const list = (!isAdmin && bkVisible)
          ? (bkUnits || []).filter((u) => bkVisible.has(String(u.name)))
          : (bkUnits || []);
        list.forEach((u) => {
          sel.appendChild(h(`<option value="${esc(u.name)}">${esc(u.path || u.name)}</option>`));
        });
        if (!isAdmin && Session.user && Session.user.unit) sel.value = Session.user.unit;
      };
      fillUnits();

      on($('#bk-dl', card), 'click', async () => {
        const btn = $('#bk-dl', card);
        if (btn.disabled) return;
        const v = sel.value;
        const label = (sel.options[sel.selectedIndex] || {}).textContent || '备份';
        const withImages = $('#bk-images', card).value !== '0';
        btn.disabled = true;
        const oldText = btn.textContent;
        btn.textContent = '正在备份…';
        setDlBar(0, '正在生成备份文件…');
        try {
          const res = await fetch(API.base + '/api/backup?unit=' + encodeURIComponent(v)
            + '&images=' + (withImages ? '1' : '0'), {
            headers: Session.token ? { Authorization: 'Bearer ' + Session.token } : {},
          });
          if (!res.ok) {
            let m = '备份失败 ' + res.status;
            try { const j = await res.json(); if (j && j.error) m = j.error; } catch (e) { /* 非 JSON 响应 */ }
            throw new Error(m);
          }
          const chunks = [];
          let got = 0, lastPct = 0;
          // chunked 无 Content-Length：按已接收字节推进，封顶 95%，收完跳 100%
          const show = () => {
            const pct = Math.min(95, got / (64 * 1048576) * 95);
            if (pct - lastPct >= 1) {
              lastPct = pct;
              setDlBar(pct, `正在生成备份文件… 已接收 ${(got / 1048576).toFixed(1)} MB`);
            }
          };
          if (res.body && res.body.getReader) {
            const reader = res.body.getReader();
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              if (part.value && part.value.length) { chunks.push(part.value); got += part.value.length; show(); }
            }
          } else {
            const blob = await res.blob();
            chunks.push(blob); got = blob.size; show();
          }
          const fname = `backup-${String(label).replace(/[\\/:*?"<>|\s]+/g, '')}${withImages ? '' : '-无图片'}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.zip`;
          const url = URL.createObjectURL(new Blob(chunks, { type: 'application/zip' }));
          const a = document.createElement('a');
          a.href = url; a.download = fname;
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 10000);
          setDlBar(100, `<span style="color:var(--ok)">备份完成：${(got / 1048576).toFixed(1)} MB</span>`);
          toast('备份文件已下载', 'ok');
        } catch (e) {
          setDlBar(null, `<span style="color:var(--danger)">${esc(e.message)}</span>`);
          toast(e.message, 'err');
        } finally {
          btn.disabled = false; btn.textContent = oldText;
        }
      });

      on($('#bk-pick', card), 'click', () => { $('#bk-file', card).click(); });

      on($('#bk-file', card), 'change', async function () {
        const f = this.files && this.files[0];
        if (!f) return;
        info.innerHTML = '正在上传备份文件…';
        runBtn.disabled = true;
        pkgContent = '';
        preview = null;
        // 上一次选了文件但没点开始恢复：先取消那个会话，避免占用服务端的唯一恢复槽位
        if (restoreId) {
          try { await API.post('/api/restore/upload/abort', { id: restoreId }); } catch (e) { /* 已失效则忽略 */ }
          restoreId = '';
        }
        setRunBar(0, `正在上传备份文件… 0 / ${(f.size / 1048576).toFixed(1)} MB`);
        try {
          // 与离线地图导入同款：8MB 分块读原始字节，不把整包转 base64 一次性 POST
          const begin = await API.post('/api/restore/upload/begin', { total: f.size, name: f.name });
          restoreId = begin.id;
          const CHUNK = 8 * 1024 * 1024;
          for (let off = 0; off < f.size; off += CHUNK) {
            const part = f.slice(off, Math.min(off + CHUNK, f.size));
            const bytes = new Uint8Array(await part.arrayBuffer());
            let bin = '';
            const CH = 0x8000;
            for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
            await API.post('/api/restore/upload/chunk', { id: restoreId, content: btoa(bin) });
            const done = off + bytes.length;
            setRunBar(Math.min(60, done / f.size * 60),
              `正在上传备份文件… ${(done / 1048576).toFixed(1)} / ${(f.size / 1048576).toFixed(1)} MB`);
          }
          setRunBar(60, '正在解析并校验备份文件…');
          const pv = await API.post('/api/restore/upload/preview', { id: restoreId });
          if (!pv || pv.format !== 'estate-backup') throw new Error('这不是本系统的备份文件（缺少格式标识）');
          preview = pv;
          const c = pv.counts || {};
          const kb = (f.size / 1024).toFixed(f.size > 1024 * 1024 ? 0 : 1);
          const mb = (Number(c.imageBytes || 0) / 1048576).toFixed(2);
          const statHtml = [
            `文件：<b>${esc(f.name)}</b>（${kb} KB）　格式：<b>${pv.zip
    ? (pv.options && pv.options.images === false ? 'ZIP 单包（未含图片）' : 'ZIP 单包（含图片）')
    : '旧版 JSON（不含图片）'}</b>`,
            `备份时间：${esc(String(pv.exportedAt || '').slice(0, 19).replace('T', ' '))}　导出人：${esc(pv.exportedBy || '（未知）')}`,
            `范围：<b>${esc((pv.scope && (pv.scope.label || pv.scope.unit)) || '全部单位')}</b>`,
            `资产 <b>${c.assets || 0}</b> 条　图片 <b>${c.images || 0}</b> 条　图片文件 <b>${c.imageFiles || 0}</b> 个${c.imageBytes ? '（' + mb + ' MB）' : ''}`
              + `　单位 <b>${c.units || 0}</b> 个　用户 <b>${c.users || 0}</b> 个　报告参数 <b>${c.reportParams || 0}</b> 项`
              + (c.map ? '　地图配置 <b>有</b>' : ''),
          ].join('<br>');
          info.innerHTML = statHtml
            + (pv.options && pv.options.images === false
              ? '<br><span class="muted">该备份导出时未包含房产图片，恢复不会改动本机现有图片</span>'
              : '')
            + (pv.allowed === false
              ? `<br><span style="color:var(--danger)"><b>无法用此备份恢复：</b>${esc(pv.reason || '备份文件包含不在你管辖范围内的数据')}</span>`
              : '');
          runBtn.disabled = pv.allowed === false;
          setRunBar(null);
        } catch (e) {
          runBtn.disabled = true;
          if (restoreId) API.post('/api/restore/upload/abort', { id: restoreId }).catch(() => {});
          restoreId = '';
          setRunBar(null);
          info.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
        } finally {
          this.value = '';
        }
      });

      on(runBtn, 'click', async () => {
        if (!restoreId || !preview) return;
        if (preview.allowed === false) { toast('该备份含范围外数据，已整包拒绝', 'err'); return; }
        const mode = $('#bk-mode', card).value;
        const c = preview.counts || {};
        const scopeTxt = (preview.scope && (preview.scope.label || preview.scope.unit)) || '全部单位';
        const noImg = !!(preview.options && preview.options.images === false);
        const yes = await confirmDlg(
          `即将用该备份文件<b>${mode === 'replace' ? '覆盖' : '合并'}</b>当前数据：<br>`
          + `备份范围「${esc(scopeTxt)}」，含资产 ${c.assets || 0} 条、单位 ${c.units || 0} 个、用户 ${c.users || 0} 个、图片文件 ${c.imageFiles || 0} 个${noImg ? '（本次备份未包含图片）' : ''}。<br>`
          + (mode === 'replace'
            ? (noImg
              ? '<b style="color:var(--danger)">覆盖模式会先清空该范围内现有的资产、用户与报告参数（备份未含图片，本机现有图片文件保留），且不可撤销。</b><br>'
              : '<b style="color:var(--danger)">覆盖模式会先清空该范围内现有的资产、图片（含磁盘文件）、用户与报告参数，且不可撤销。</b><br>')
            : '合并模式会按编号覆盖同名数据，其余现有数据保留。<br>')
          + '确定继续吗？',
          '恢复数据'
        );
        if (!yes) return;
        runBtn.disabled = true;
        runBtn.textContent = '恢复中…';
        setRunBar(60, '正在准备恢复…');
        let timer = null;
        let okDone = false;
        try {
          await API.post('/api/restore/upload/finish', { id: restoreId, mode });
          await new Promise((resolve) => {
            timer = setInterval(async () => {
              let st;
              try { st = await API.get('/api/restore/upload/progress'); }
              catch (e) { return; }
              if (!st) return;
              if (st.phase === 'restoring' || st.phase === 'done' || st.phase === 'error') {
                setRunBar(60 + Math.min(39, (st.frac || 0) * 39), `正在${st.label || '恢复数据'}…`);
              }
              if (!st.running) {
                clearInterval(timer); timer = null;
                if (st.phase === 'done') {
                  okDone = true;
                  setRunBar(100);
                  const r = st.result || {};
                  info.innerHTML = `<span style="color:var(--ok)">恢复完成：${esc(st.summary || '完成')}</span>`
                    + ((r.notes || []).length ? `<br>${esc((r.notes || []).join('；'))}` : '');
                  toast('恢复完成：' + (st.summary || '完成'), 'ok');
                } else {
                  setRunBar(null);
                  info.innerHTML = `<span style="color:var(--danger)">${esc(st.error || '恢复失败')}</span>`;
                  toast(st.error || '恢复失败', 'err');
                  runBtn.disabled = false;
                }
                resolve();
              }
            }, 600);
          });
          if (okDone) {
            restoreId = ''; pkgContent = ''; preview = null;
            $('#bk-file', card).value = '';
            // 单位可能变了：刷新左侧单位树与各板块口径
            await Scope.refresh().catch(() => {});
            const ur = await API.get('/api/units').catch(() => ({}));
            bkUnits = ur.rows || [];
            bkVisible = Array.isArray(ur.visible) ? new Set(ur.visible) : null;
            fillUnits();
          }
        } catch (e) {
          if (timer) clearInterval(timer);
          setRunBar(null);
          toast(e.message, 'err');
          info.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
          runBtn.disabled = false;
        } finally {
          runBtn.textContent = '开始恢复';
        }
      });

      return card;
    }

    /**
     * 清除数据（恢复出厂设置）：清空整库业务数据与系统配置，回到全新安装状态。
     * 仅系统管理员可见。二次确认要求「确认串 + 当前登录密码」，成功后所有会话失效，
     * 弹窗内展示重建的默认账号，由用户点「返回登录页」主动登出。
     */
    function clearCard() {
      const CLEAR_WORD = 'CLEAR-ALL-DATA';
      const card = h(`<div class="card">
        <div class="card-h"><h3>清除数据（恢复出厂设置）</h3><div class="spacer"></div>
          <span class="muted" style="font-size:11.5px">仅系统管理员 · 不可撤销</span>
        </div>
        <div class="card-b">
          <div class="set-note warn" style="border-color:rgba(217,45,32,.4);background:rgba(217,45,32,.06)">
            <b style="color:var(--danger)">危险操作：</b>将永久删除本系统的<b>全部资产台账</b>
            （含地图标注的坐标与轮廓）、<b>房产图片</b>、<b>单位</b>、<b>用户与密码</b>、
            <b>地图服务配置（KEY、接口地址、默认视野）</b>、<b>分析报告参数</b>、<b>操作日志</b>，
            并把业务编号序列重置为全新状态。<b>此操作不可撤销</b>，
            请务必先在上方「数据备份与恢复」下载<b>整库备份</b>。
            <br>执行后会重建与全新安装相同的默认账号
            <span class="mono">admin / admin123</span> 与
            <span class="mono">unitadmin / unitadmin123</span>，
            并让所有已登录会话立即失效。表结构与
            <span class="mono">data/dbconfig.json</span> 连接配置不受影响；
            操作日志会保留一条本次清除记录以便审计。
          </div>
          <div class="set-row" style="align-items:center;gap:10px;margin-top:12px;flex-wrap:wrap">
            <button class="btn danger sm" id="clr-run">清除数据…</button>
            <span class="muted" style="font-size:11.5px">需输入确认串与当前登录密码，二次确认后才会执行</span>
          </div>
          <div class="muted" id="clr-info" style="font-size:11.5px;line-height:1.8;margin-top:8px"></div>
        </div>
      </div>`);

      on($('#clr-run', card), 'click', () => {
        const box = h(`<div style="font-size:13px;line-height:1.8">
          <div class="set-note warn" style="border-color:rgba(217,45,32,.4);background:rgba(217,45,32,.06)">
            <b style="color:var(--danger)">即将清除全部数据，且不可撤销。</b><br>
            请再次确认已下载整库备份。清除后资产、图片、单位、用户、地图 KEY 与报告参数都会被删除，
            系统会回到刚安装的状态。
          </div>
          <div class="field" style="margin-top:12px">
            <label>请输入确认串 <span class="mono" style="user-select:all">${CLEAR_WORD}</span></label>
            <input class="inp" id="clr-word" autocomplete="off" spellcheck="false" placeholder="${CLEAR_WORD}">
          </div>
          <div class="field" style="margin-top:10px">
            <label>当前登录密码</label>
            <input class="inp" id="clr-pwd" type="password" autocomplete="current-password" placeholder="请输入当前账号的登录密码">
          </div>
          <div id="clr-err" style="color:var(--danger);font-size:12px;min-height:17px;margin-top:8px"></div>
        </div>`);

        let dlg = null;
        let confirmBtn = null;
        const doClear = async () => {
          const word = String($('#clr-word', box).value || '').trim();
          const pwd = String($('#clr-pwd', box).value || '');
          const err = $('#clr-err', box);
          if (word !== CLEAR_WORD) { err.textContent = '确认串不正确，请原样输入 ' + CLEAR_WORD; return; }
          if (!pwd) { err.textContent = '请输入当前登录密码'; return; }
          if (!confirmBtn) return;
          err.textContent = '';
          confirmBtn.disabled = true;
          confirmBtn.textContent = '清除中…';
          try {
            const r = await API.post('/api/system/clear', { confirm: word, password: pwd });
            const notes = (r.notes || []).length
              ? '<div class="muted" style="margin-top:8px">' + esc(r.notes.join('；')) + '</div>' : '';
            // 请求期间若被关闭，重新挂回，保证用户一定能看到默认账号信息
            if (!document.body.contains(dlg.mask)) document.body.appendChild(dlg.mask);
            // 成功：把弹窗改成结果页，只留「返回登录页」一个出口，避免用户误以为仍在线
            box.innerHTML = `<div style="font-size:13px;line-height:1.9">
              <div style="color:var(--ok);font-weight:600;margin-bottom:6px">清除完成</div>
              <div>${esc(r.summary || '')}</div>
              <div style="margin-top:10px">所有登录会话已失效，请用重建的默认账号重新登录：</div>
              <div class="mono" style="font-size:14px;margin:4px 0">admin / admin123</div>
              <div class="muted">首次登录后请立即修改密码。若之前配置过地图 KEY，需要重新填写。</div>
              ${notes}
            </div>`;
            clear(dlg.foot);
            const back = h('<button class="btn pri">返回登录页</button>');
            on(back, 'click', () => {
              dlg.close();
              Session.clear();
              Scope.reset();
              document.body.classList.remove('nav-open');
              renderLogin();
            });
            dlg.foot.appendChild(back);
            $('#clr-info', card).textContent = '清除完成，已回到全新系统状态。';
          } catch (e) {
            err.textContent = e.message || '清除失败';
            confirmBtn.disabled = false;
            confirmBtn.textContent = '确认清除';
          }
        };

        dlg = modal({
          title: '清除数据 · 二次确认',
          bodyNode: box,
          maskClose: false,
          buttons: [
            { text: '取消', onClick: (c) => { c(); } },
            { text: '确认清除', cls: 'danger', onClick: () => { doClear(); } },
          ],
        });
        confirmBtn = dlg.foot.querySelector('button.danger');
      });

      return card;
    }

    /** 保存报告参数：汇总页走批量接口；旧后端无该接口时逐单位回退 */
    async function saveReport() {
      if (!rep) return;
      if (rep.mode === 'summary') {
        const rows = (rep.rows || []).map((u) => ({ key: u.key, values: u.values }));
        const removes = rep.removed || [];
        try {
          rep = await API.put('/api/settings/report/batch', { rows, removes });
        } catch (e) {
          if (!/404|不存在|not found/i.test(String((e && e.message) || ''))) throw e;
          // 旧后端的单单位接口本就允许系统管理员指定 unit；逐行提交以兼容「还没重启服务」
          for (const r of rows) {
            const has = (rep.params || []).some((p) => String((r.values || {})[p.key] || '') !== '');
            await API.put('/api/settings/report', has
              ? Object.assign({ unit: r.key }, r.values)
              : { unit: r.key, reset: true });
          }
          for (const k of removes) await API.put('/api/settings/report', { unit: k, reset: true });
          rep = await API.get('/api/settings/report');
        }
        rep.removed = [];
      } else {
        const patch = { unit: rep.unitKey || '' };
        (rep.params || []).forEach((p) => { patch[p.key] = rep.values[p.key]; });
        const r2 = await API.put('/api/settings/report', patch);
        rep.values = r2.values;
      }
      repDirty = false;
    }

    /** 底部保存栏 */
    function footerBar() {
      const bar = h(`<div class="set-foot">
        <span class="muted" id="st-hint" style="font-size:11.5px"></span>
        <div class="spacer"></div>
        <button class="btn sm" id="st-reload">放弃修改</button>
        <button class="btn pri sm" id="st-save">保存设置</button>
      </div>`);
      const hint = $('#st-hint', bar);
      const sync = () => {
        const d2 = dirty || repDirty;
        hint.innerHTML = d2 ? '<span style="color:var(--warn)">有未保存的修改</span>' : '已是最新';
      };
      self._sync = sync;
      sync();
      on($('#st-save', bar), 'click', async () => {
        try {
          let savedMap = false;
          if (isAdmin && dirty) {
            const r = await API.put('/api/settings/map', {
              provider: cur.provider, keys: cur.keys, center: cur.center,
              endpoints: cur.endpoints || {}, offline: cur.offline || { auto: true },
            });
            cur = JSON.parse(JSON.stringify(r.map));
            cur.offline = cur.offline || { auto: true };
            data.map = r.map;
            dirty = false;
            savedMap = true;
            // 管理员主动切换服务商：清掉「SDK 加载失败」留下的自动降级记忆
            if (typeof Geo.resetFallback === 'function') Geo.resetFallback();
            await Geo.config(true); // 让地图页立即拿到新配置
          }
          if (rep && repDirty) await saveReport();
          toast(savedMap ? '已保存，重新进入地图页面即可生效' : '已保存', 'ok');
          render();
        } catch (e) { toast(e.message, 'err'); }
      });
      on($('#st-reload', bar), 'click', () => { self.render(root); });
      return bar;
    }

    load();
  },
};
