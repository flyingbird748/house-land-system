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

    /* ---------------- 载入 ---------------- */

    const isAdmin = Session.isSysAdmin();   // 单位管理员只看得到报告参数卡片

    async function load() {
      wrap.innerHTML = '<div class="empty">加载中…</div>';
      try {
        if (isAdmin) {
          data = await API.get('/api/settings/map');
          cur = JSON.parse(JSON.stringify(data.map));
          dirty = false;
        }
        rep = await API.get('/api/settings/report').catch(() => null);
        repDirty = false;
        bkUnits = ((await API.get('/api/units').catch(() => ({}))).rows) || [];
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
        wrap.appendChild(keyCard());
        wrap.appendChild(endpointCard());
        wrap.appendChild(viewCard());
        (data.providers || []).forEach((p) => wrap.appendChild(guideCard(p)));
      }
      if (rep) wrap.appendChild(reportCard());
      wrap.appendChild(backupCard());
      wrap.appendChild(footerBar());
    }

    /** 顶部：当前生效状态 */
    function statusCard() {
      const p = providerOf(cur.provider);
      const hasKey = !!String((cur.keys || {})[cur.provider] || '').trim();
      return h(`<div class="card">
        <div class="card-h"><h3>地图服务</h3><div class="spacer"></div>
          <span class="tag ${hasKey ? 'g' : 'n'}">${hasKey ? '密钥已配置' : '未配置密钥'}</span>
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
        const it = h(`<div class="set-prov ${active ? 'on' : ''}" data-p="${esc(p.key)}">
          <div class="hd"><span class="nm">${esc(p.name)}</span>${active ? '<span class="tag b">生效中</span>' : ''}${hasKey ? '<span class="tag g">已填密钥</span>' : '<span class="tag n">未填</span>'}</div>
          <div class="sub">${esc(p.sdk || '')}</div>
          <div class="sub">坐标系：${esc(p.coord || '-')}</div>
          <div class="sub">需要：${esc((p.needServices || []).join('、'))}</div>
        </div>`);
        on(it, 'click', () => { if (cur.provider !== p.key) { cur.provider = p.key; dirty = true; render(); } });
        grid.appendChild(it);
      });
      return card;
    }

    /** 密钥配置 + 连通性测试 */
    function keyCard() {
      const p = providerOf(cur.provider);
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
      (data.providers || []).forEach((p) => {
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

    /** 报告参数：系统管理员看各单位汇总（只读），单位管理员编辑本单位 */
    function reportCard() {
      return rep.mode === 'summary' ? summaryCard() : unitCard();
    }

    /** 系统管理员：各单位参数汇总（只读） */
    function summaryCard() {
      const head = (rep.params || []).map((p) =>
        `<th style="text-align:right;white-space:nowrap">${esc(p.short || p.label)}${p.unit ? '（' + esc(p.unit) + '）' : ''}</th>`).join('');
      const rows = (rep.rows || []).map((u) => {
        const pad = '\u3000'.repeat(Math.min(u.depth || 0, 5));
        const cells = (rep.params || []).map((p) => {
          const v = u.values[p.key];
          const txt = (v === '' || v === undefined || v === null)
            ? '<span class="muted">\u2014</span>' : esc(String(v));
          return `<td class="mono" style="text-align:right">${txt}</td>`;
        }).join('');
        const tail = u.virtual ? ' <span class="muted" style="font-size:11px">（台账单位，未登记）</span>' : '';
        return `<tr><td>${pad}${esc(u.name)}${tail}</td>${cells}</tr>`;
      }).join('');
      const tCells = (rep.params || []).map((p) => {
        const t = rep.totals[p.key];
        const txt = (t === null || t === undefined || t === '')
          ? '<span class="muted">未设置</span>' : `<b>${esc(String(t))}</b>`;
        return `<td class="mono" style="text-align:right">${txt}</td>`;
      }).join('');
      const card = h(`<div class="card">
        <div class="card-h"><h3>分析报告参数（汇总）</h3><div class="spacer"></div>
          <span class="muted" style="font-size:11.5px">只读 · 由各单位分别维护后自动汇总</span>
        </div>
        <div class="card-b">
          <div class="set-note">
            报告里的「编制干部职工人数 / 现有干部职工人数 / 内设科室数 / 税务所数」在资产台账中并不存在，
            由<b>各单位</b>按人事口径自行维护；此处是<b>各单位数值相加的汇总</b>（截止日期取各单位中最晚的一个），
            <b>只读，不可修改</b>。某参数各单位都未填写时显示「未设置」，报告会按兜底规则自动推算
            （规则见首页「分析报告 → 替代规则」）。
          </div>
          <div class="tbl-wrap" style="margin-top:10px">
            <table class="tbl">
              <thead><tr><th style="min-width:200px">单位</th>${head}</tr></thead>
              <tbody>
                ${rows || '<tr><td colspan="99" class="muted">尚未建立单位</td></tr>'}
                <tr style="background:#f8fafd"><td><b>合计</b>（${rep.setCount || 0} / ${rep.unitCount || 0} 个单位已填）</td>${tCells}</tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>`);
      return card;
    }

    /** 单位管理员：维护本单位参数 */
    function unitCard() {
      const card = h(`<div class="card">
        <div class="card-h"><h3>分析报告参数 · ${esc(rep.unitName || '本单位')}</h3><div class="spacer"></div>
          <span class="muted" style="font-size:11.5px">仅本单位可见；留空时由报告引擎自动推算</span>
        </div>
        <div class="card-b">
          <div class="set-note">
            这里填的是<b>本单位</b>的口径数据（编制人数、现有干部职工、内设科室、税务所、报告截止日期）。
            系统管理员在系统设置里看到的是各单位数值的<b>汇总</b>；留空的项不影响汇总，
            只是本单位该参数不参与相加（全部单位都留空时报告按兜底规则推算）。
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
          <input class="inp mono" data-rp="${esc(p.key)}" value="${empty ? '' : esc(String(v))}"
            placeholder="留空自动推算" ${p.key === 'asOf' ? '' : 'inputmode="numeric"'}>
          <div class="muted" style="font-size:11px;line-height:1.7;margin-top:5px">
            ${esc(p.hint || '')}<br>兜底：${esc(p.fallback || '')}
          </div>
        </div>`);
        // 用 input 而非 change：自动填充/粘贴只触发 input，change 要等失焦且不一定触发
        on($('[data-rp]', f), 'input', function () {
          rep.values[p.key] = this.value.trim();
          repDirty = true;
          if (self._sync) self._sync();
        });
        row.appendChild(f);
      });
      return card;
    }

    /** 注册获取 Key 的详细指引 */
    function guideCard(p) {
      const expanded = p.key === cur.provider;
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
      const card = h(`<div class="card">
        <div class="card-h">
          <h3>如何获取 ${esc(p.name)} 的密钥</h3>
          <div class="spacer"></div>
          <button class="btn sm" data-tg="${esc(p.key)}">${expanded ? '收起' : '展开'}</button>
        </div>
        <div class="card-b" id="gd-${esc(p.key)}" style="${expanded ? '' : 'display:none'}">
          <div class="set-note">以下步骤在天地图 / 腾讯位置服务官网完成，申请到的密钥粘贴到上方「密钥配置」里即可。</div>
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

    /** 数据备份与恢复：备份本单位及下级单位，或从备份文件恢复 */
    function backupCard() {
      const card = h(`<div class="card">
        <div class="card-h"><h3>数据备份与恢复</h3><div class="spacer"></div>
          <span class="muted" style="font-size:11.5px">按单位范围备份 · 可整库</span>
        </div>
        <div class="card-b">
          <div class="set-note">
            备份内容为：<b>资产台账</b>（含地图标注的坐标与轮廓）、<b>房产图片元信息</b>、<b>单位信息</b>、
            <b>用户信息与密码</b>、<b>分析报告参数</b>${isAdmin ? '、<b>地图服务配置</b>' : ''}。
            <br>${isAdmin
    ? '系统管理员可备份<b>任意单位</b>或<b>整库</b>；'
    : '单位管理员可备份<b>本单位及全部下级单位</b>；'}选中上级单位时自动带上它的全部下级。
            房产图片的<b>二进制文件不进备份包</b>，整机迁移时需另行拷贝 <span class="mono">data/images/</span> 目录。
          </div>

          <div class="set-row" style="align-items:flex-end;gap:10px;margin-top:12px;flex-wrap:wrap">
            <div class="field" style="min-width:240px;flex:1">
              <label>备份范围</label>
              <select class="inp" id="bk-unit"></select>
            </div>
            <button class="btn pri sm" id="bk-dl">下载备份文件</button>
          </div>

          <div class="set-note" style="margin-top:14px">
            <b>恢复</b>：选中备份文件后点「开始恢复」。
            <br>· <b>合并</b>（推荐）：按编号覆盖写入，范围内现有而备份里没有的数据<b>保留</b>；
            <br>· <b>覆盖</b>：先清空范围内现有的资产 / 图片 / 用户 / 报告参数再写入（<b>单位只更新不删除</b>）。
            <br>恢复后用户可用备份时的<b>原密码</b>登录。非系统管理员只能恢复本单位及下级单位的数据。
          </div>
          <div class="set-row" style="align-items:flex-end;gap:10px;margin-top:10px;flex-wrap:wrap">
            <input type="file" id="bk-file" accept="application/json,.json" style="display:none">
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
        </div>
      </div>`);

      const sel = $('#bk-unit', card);
      const info = $('#bk-info', card);
      const runBtn = $('#bk-run', card);
      let payload = null;

      const fillUnits = () => {
        clear(sel);
        if (isAdmin) sel.appendChild(h('<option value="__all__">全部单位（整库）</option>'));
        (bkUnits || []).forEach((u) => {
          sel.appendChild(h(`<option value="${esc(u.name)}">${esc(u.path || u.name)}</option>`));
        });
        if (!isAdmin && Session.user && Session.user.unit) sel.value = Session.user.unit;
      };
      fillUnits();

      on($('#bk-dl', card), 'click', async () => {
        const v = sel.value;
        const label = (sel.options[sel.selectedIndex] || {}).textContent || '备份';
        try {
          await downloadAuth('/api/backup?unit=' + encodeURIComponent(v),
            `backup-${String(label).replace(/[\\/:*?"<>|\s]+/g, '')}-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}.json`);
          toast('备份文件已下载', 'ok');
        } catch (e) { toast(e.message, 'err'); }
      });

      on($('#bk-pick', card), 'click', () => { $('#bk-file', card).click(); });

      on($('#bk-file', card), 'change', async function () {
        const f = this.files && this.files[0];
        if (!f) return;
        try {
          const txt = await f.text();
          const j = JSON.parse(txt);
          if (!j || j.format !== 'estate-backup') throw new Error('这不是本系统的备份文件（缺少格式标识）');
          payload = j;
          const c = j.counts || {};
          const kb = (f.size / 1024).toFixed(f.size > 1024 * 1024 ? 0 : 1);
          info.innerHTML = [
            `文件：<b>${esc(f.name)}</b>（${kb} KB）`,
            `备份时间：${esc(String(j.exportedAt || '').slice(0, 19).replace('T', ' '))}　导出人：${esc(j.exportedBy || '（未知）')}`,
            `范围：<b>${esc((j.scope && (j.scope.label || j.scope.unit)) || '全部单位')}</b>`,
            `资产 <b>${c.assets || 0}</b> 条　图片 <b>${c.images || 0}</b> 条　单位 <b>${c.units || 0}</b> 个`
              + `　用户 <b>${c.users || 0}</b> 个　报告参数 <b>${c.reportParams || 0}</b> 项`
              + (c.map ? '　地图配置 <b>有</b>' : ''),
          ].join('<br>');
          runBtn.disabled = false;
        } catch (e) {
          payload = null;
          runBtn.disabled = true;
          info.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
        }
      });

      on(runBtn, 'click', async () => {
        if (!payload) return;
        const mode = $('#bk-mode', card).value;
        const c = payload.counts || {};
        const scopeTxt = (payload.scope && (payload.scope.label || payload.scope.unit)) || '全部单位';
        const yes = await confirmDlg(
          `即将用该备份文件<b>${mode === 'replace' ? '覆盖' : '合并'}</b>当前数据：<br>`
          + `备份范围「${esc(scopeTxt)}」，含资产 ${c.assets || 0} 条、单位 ${c.units || 0} 个、用户 ${c.users || 0} 个。<br>`
          + (mode === 'replace'
            ? '<b style="color:var(--danger)">覆盖模式会先清空该范围内现有的资产、图片、用户与报告参数，且不可撤销。</b><br>'
            : '合并模式会按编号覆盖同名数据，其余现有数据保留。<br>')
          + '确定继续吗？',
          '恢复数据'
        );
        if (!yes) return;
        runBtn.disabled = true;
        runBtn.textContent = '恢复中…';
        try {
          const r = await API.post('/api/restore', { payload, mode });
          toast('恢复完成：' + r.summary, 'ok');
          info.innerHTML = `<span style="color:var(--ok)">恢复完成：${esc(r.summary)}</span>`
            + ((r.notes || []).length ? `<br>${esc((r.notes || []).join('；'))}` : '');
          payload = null;
          $('#bk-file', card).value = '';
          // 单位可能变了：刷新左侧单位树与各板块口径
          await Scope.refresh().catch(() => {});
          bkUnits = ((await API.get('/api/units').catch(() => ({}))).rows) || [];
          fillUnits();
        } catch (e) {
          toast(e.message, 'err');
          info.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
        } finally {
          runBtn.textContent = '开始恢复';
        }
      });

      return card;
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
            const r = await API.put('/api/settings/map', { provider: cur.provider, keys: cur.keys, center: cur.center, endpoints: cur.endpoints || {} });
            cur = JSON.parse(JSON.stringify(r.map));
            data.map = r.map;
            dirty = false;
            savedMap = true;
            await Geo.config(true); // 让地图页立即拿到新配置
          }
          if (rep && repDirty) {
            const patch = { unit: rep.unitKey || '' };
            (rep.params || []).forEach((p) => { patch[p.key] = rep.values[p.key]; });
            const r2 = await API.put('/api/settings/report', patch);
            rep.values = r2.values;
            repDirty = false;
          }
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
