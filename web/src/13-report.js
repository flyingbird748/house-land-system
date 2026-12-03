'use strict';
/* ============================================================
 *  report —— 土地房屋资产统计分析报告（首页）
 *
 *  报告正文由后端 /api/report 按 server/assets/report-template.md 自动汇总生成，
 *  模板里的每个填空（`____`）都已规范化为具名占位符 {{令牌}}。
 *  本页除正文外，还列出「占位符 → 本次取值 → 替代规则」对照表，方便核对口径。
 * ============================================================ */

/**
 * 区域快捷分组（仅系统管理员可见）。
 * 用「简称」登记：运行时按简称从 Scope.units（全称）反查，跨项目 / 单位全称变化都不受影响。
 * 2026-11-19 核对：库内 55 个基层单位，用户原名单 53 个 + 江北 / 渝北（加入中心城区）后全覆盖。
 */
const REPORT_GROUPS = [
  { key: 'city', label: '市局机关及派出机构', short: ['市局机关','第一税务分局','第三税务分局','保税区分局','稽查局','第一稽查局','第二稽查局','第三稽查局','第四稽查局','第五稽查局','第六稽查局','第七稽查局','第八稽查局'] },
  { key: 'core', label: '中心城区单位', short: ['渝中区税务','大渡口区税务局','沙坪坝区税务局','巴南区税务局','九龙坡区税务局','南岸区税务局','北碚区税务局','经开区税务局','两江新区税务局','高新区税务局','江北区税务局','渝北区税务局'] },
  { key: 'west', label: '渝西地区单位', short: ['江津区税务局','合川区税务局','永川区税务局','大足区税务局','璧山区税务局','铜梁区税务局','潼南区税务局','荣昌区税务局'] },
  { key: 'newcity', label: '渝东新城地区单位', short: ['涪陵区税务局','长寿区税务局','南川区税务局','綦江区税务局','万盛区税务局','垫江县税务局'] },
  { key: 'northeast', label: '渝东北地区单位', short: ['万州区税务局','开州区税务局','梁平区税务局','城口县税务局','丰都县税务局','忠县税务局','云阳县税务局','奉节县税务局','巫山县税务局','巫溪县税务局'] },
  { key: 'southeast', label: '渝东南地区单位', short: ['黔江区税务局','武隆区税务局','石柱县税务局','秀山县税务局','酉阳县税务局','彭水县税务局'] },
];

Pages.report = {
  title: '分析报告',

  render(root) {
    clear(root);
    const self = this;
    let data = null;
    let ruleOpen = false;
    // 区域快捷状态：activeKey=null 走原单位树口径；'custom' 用 customUnits；其余为分组 key
    let activeKey = null;
    let customUnits = [];
    let customOpen = false;

    /** 简称 → 全称：从当前可见单位列表反查，找不到则跳过（不写死全称） */
    function resolveGroupUnits(shortList) {
      const units = Scope.units || [];
      const shortOf = (full) => Scope.shortNames[full] || full;
      const out = [];
      shortList.forEach((s) => {
        const want = String(s).trim();
        let hit = units.find((u) => shortOf(u) === want || u === want);
        if (!hit && !/局$/.test(want)) hit = units.find((u) => shortOf(u) === want + '局' || u === want + '局');
        if (hit) out.push(hit);
      });
      return out;
    }

    /** 当前生效的单位范围：null = 单位树原口径 */
    function effectiveUnits() {
      if (!activeKey) return null;
      if (activeKey === 'custom') return customUnits.slice();
      const g = REPORT_GROUPS.find((x) => x.key === activeKey);
      return g ? resolveGroupUnits(g.short) : null;
    }

    const wrap = h('<div class="rp-wrap"></div>');
    const mainCol = h('<div class="rp-main"></div>');
    const quickHost = h('<div class="rp-quick-host"></div>');
    const reportHost = h('<div class="rp-report-host"></div>');
    mainCol.appendChild(quickHost);
    mainCol.appendChild(reportHost);
    const sideHost = h('<div class="rp-side-host"></div>');
    wrap.appendChild(mainCol);
    wrap.appendChild(sideHost);
    root.appendChild(wrap);

    /** 只重建快捷栏（切换分组 / 自定义开关时调用），报告正文由 load 单独刷新 */
    function refreshQuick() {
      clear(quickHost);
      const qb = quickBar();
      if (qb) quickHost.appendChild(qb);
    }

    /** 是否可查看区域快捷分组 / 自定义分组：系统管理员，或绑定到顶级汇总单位的用户（含单位管理员/录入员/浏览员） */
    function canGroups() {
      return Session.isSysAdmin() || Session.isTopUnitUser();
    }

    /** 只重建右侧区域组一览（切换分组时同步高亮，报告正文不受影响） */
    function refreshSide() {
      clear(sideHost);
      if (!canGroups()) return;
      const sd = groupSidebar();
      if (sd) sideHost.appendChild(sd);
    }

    async function load() {
      // 只把报告正文区置为加载态，保留快捷栏 DOM（自定义连续勾选时面板不能被重建）
      reportHost.innerHTML = '<div class="empty">正在汇总生成分析报告…</div>';
      try {
        const units = effectiveUnits();
        let q = Scope.params();
        if (activeKey && activeKey !== 'custom' && (!units || !units.length)) {
          // 该组的简称在当前单位列表里一个都没匹配到：明确提示，避免"点了没反应"
          toast('该分组的单位在当前系统中未找到匹配项，报告仍按单位树口径显示', 'err');
        }
        if (units && units.length) {
          q = Object.assign({}, q, { unit: units.join(','), unitMode: 'exact' });
          const g = REPORT_GROUPS.find((x) => x.key === activeKey);
          q.label = activeKey === 'custom' ? '自定义单位范围' : (g ? g.label : Scope.label());
        } else if (activeKey === 'custom' && !units.length) {
          // 自定义但一个都没勾：传一个不可能命中的单位，得到空报告而不是错误
          q = Object.assign({}, q, { unit: '__none__', unitMode: 'exact', label: '自定义单位范围（未选择）' });
        }
        data = await API.getQ('/api/report', q);
      } catch (e) {
        reportHost.innerHTML = `<div class="empty"><div class="ic">⚠</div><div>${esc(e.message)}</div></div>`;
        return;
      }
      draw();
    }

    /* ---------------- 工具条 ---------------- */

    function toolbar() {
      const bar = h(`<div class="rp-bar">
        <div class="rp-meta" id="rp-meta"></div>
        <div class="spacer"></div>
        ${Session.isSysAdmin() ? '<button class="btn sm" id="rp-tpl">✎ 编辑模板</button>' : ''}
        <button class="btn sm" id="rp-rule">≡ 替代规则</button>
        <button class="btn sm" id="rp-copy">⧉ 复制全文</button>
        <button class="btn sm" id="rp-md">⇩ 下载 Markdown</button>
        <button class="btn sm" id="rp-print">⎙ 打印 / 存为 PDF</button>
        <button class="btn sm" id="rp-refresh">↻ 刷新</button>
      </div>`);

      const meta = $('#rp-meta', bar);
      const m = data.meta || {};
      meta.innerHTML = [
        `<span class="rp-chip">统计范围：<b>${esc((m && m.scopeLabel) || Scope.label())}</b></span>`,
        `<span class="rp-chip">资产 <b>${fmt.n(m.total)}</b> 处</span>`,
        `<span class="rp-chip">总面积 <b>${fmt.area(m.totalArea)}</b> ㎡</span>`,
        `<span class="rp-chip">自有 <b>${fmt.n(m.own)}</b> · 借入 <b>${fmt.n(m.borrow)}</b> · 租入 <b>${fmt.n(m.rentIn)}</b></span>`,
        `<span class="rp-chip" title="报告口径参数：统计范围内各单位参数之和（由各单位自行维护）；各单位都未填写时由报告引擎自动推算">口径参数：<b>${esc(paramScopeTxt(m))}</b></span>`,
        `<span class="rp-chip">截止 <b>${esc(m.asOf || '')}</b></span>`,
      ].join('');

      on($('#rp-refresh', bar), 'click', () => load());
      const tplBtn = $('#rp-tpl', bar);
      if (tplBtn) on(tplBtn, 'click', openTemplateEditor);
      on($('#rp-rule', bar), 'click', () => { ruleOpen = !ruleOpen; draw(); });
      on($('#rp-print', bar), 'click', () => window.print());
      on($('#rp-md', bar), 'click', () => {
        const name = `土地房屋资产统计分析报告-${(data.meta && data.meta.scopeLabel) || Scope.label()}-${(data.meta && data.meta.asOf) || ''}.md`;
        downloadText(name, data.markdown, 'text/markdown;charset=utf-8');
      });
      on($('#rp-copy', bar), 'click', () => {
        const txt = data.markdown;
        const done = () => toast('报告全文已复制到剪贴板', 'ok');
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(txt).then(done).catch(() => fallbackCopy(txt, done));
        } else fallbackCopy(txt, done);
      });
      return bar;
    }

    /** 口径参数来源：单单位 / 多单位合计 / 自动推算 */
    function paramScopeTxt(m) {
      if (m.paramScope === 'unit') return m.paramUnit || '本单位';
      if (m.paramScope === 'sum') return `${m.paramCount || 0} 个单位合计`;
      return '自动推算';
    }

    function fallbackCopy(txt, done) {
      const ta = h('<textarea style="position:fixed;left:-9999px;top:0"></textarea>');
      ta.value = txt;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); done(); } catch (e) { toast('复制失败，请改用「下载 Markdown」', 'err'); }
      document.body.removeChild(ta);
    }

    /** 纯前端下载：Blob + a[download] */
    function downloadText(name, text, mime) {
      const blob = new Blob(['\ufeff' + text], { type: mime || 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = h('<a style="display:none"></a>');
      a.href = url;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(url); document.body.removeChild(a); }, 500);
    }

    /* ---------------- 报告模板编辑（仅系统管理员） ---------------- */

    async function openTemplateEditor() {
      if (!Session.isSysAdmin()) return;
      let cfg;
      try {
        cfg = await API.get('/api/settings/report-template');
      } catch (e) {
        toast('读取模板失败：' + e.message, 'err');
        return;
      }
      const body = h(`<div class="rp-tpl-edit">
        <div class="rp-tpl-tip">正文由模板 + 自动汇总数据生成。改文字、调整段落顺序都可以；<b>{{占位符}}</b> 会被实时数据替换，请勿改成不存在的令牌。</div>
        <div class="rp-tpl-tokens"><b>可用占位符（${(cfg.tokens || []).length} 个，点击插入）：</b>
          <div class="rp-tpl-token-list"></div>
        </div>
        <textarea class="rp-tpl-area" spellcheck="false"></textarea>
        <div class="rp-tpl-foot">
          <span class="muted">${cfg.isCustom ? '当前使用：自定义模板' : '当前使用：系统默认模板'}</span>
          <span class="spacer"></span>
          <button class="btn sm" data-a="reset">恢复默认</button>
          <button class="btn sm" data-a="cancel">取消</button>
          <button class="btn sm pri" data-a="save">保存并预览</button>
        </div>
      </div>`);
      const area = $('.rp-tpl-area', body);
      area.value = cfg.template || '';
      const tokenList = $('.rp-tpl-token-list', body);
      (cfg.tokens || []).forEach((t) => {
        const chip = h(`<span class="rp-tpl-token" title="点击插入 {{${esc(t)}}}">${esc(t)}</span>`);
        on(chip, 'click', () => {
          const pos = area.selectionStart;
          const txt = '{{' + t + '}}';
          area.value = area.value.slice(0, pos) + txt + area.value.slice(area.selectionEnd);
          area.focus();
          area.selectionStart = area.selectionEnd = pos + txt.length;
        });
        tokenList.appendChild(chip);
      });
      const dlg = modal({
        title: '编辑分析报告模板',
        size: 'wide',
        footer: false,
        bodyNode: body,
        maskClose: false,
      });
      $$('[data-a]', body).forEach((el) => on(el, 'click', async () => {
        const act = el.dataset.a;
        if (act === 'cancel') { dlg.close(); return; }
        if (act === 'reset') {
          const yes = await confirmDlg('恢复为系统默认模板？你编辑的自定义文字将被清除。', '恢复默认', '恢复默认');
          if (!yes) return;
          try {
            await API.put('/api/settings/report-template', { reset: true });
            dlg.close(); toast('已恢复默认模板', 'ok'); load();
          } catch (e) { toast('恢复失败：' + e.message, 'err'); }
          return;
        }
        if (act === 'save') {
          const text = area.value;
          if (!text.trim()) { toast('模板内容不能为空', 'err'); return; }
          try {
            await API.put('/api/settings/report-template', { template: text });
            dlg.close(); toast('模板已保存，报告已重新生成', 'ok'); load();
          } catch (e) { toast('保存失败：' + e.message, 'err'); }
        }
      }));
      setTimeout(() => area.focus(), 50);
    }

    /* ---------------- 规则对照表 ---------------- */

    function ruleTable() {
      const box = h(`<div class="card" style="margin-top:12px">
        <div class="card-h">
          <h3>占位符替代规则（共 ${(data.values || []).length} 项）</h3>
          <div class="spacer"></div>
          <span class="muted" style="font-size:11.5px">模板中的 <code>____</code> → 具名占位符 <code>{{令牌}}</code> → 自动汇总值</span>
        </div>
        <div class="card-b" style="padding:0">
          <div style="overflow:auto;max-height:520px">
            <table class="tbl fixed" style="width:820px">
              <colgroup>
                <col style="width:80px"><col style="width:150px"><col style="width:150px"><col style="width:440px">
              </colgroup>
              <thead>
                <tr><th>占位符</th><th>含义</th><th>本次取值</th><th>替代规则</th></tr>
              </thead>
              <tbody id="rp-rule-body"></tbody>
            </table>
          </div>
        </div>
      </div>`);
      const tb = $('#rp-rule-body', box);
      (data.values || []).forEach((v) => {
        const tr = h(`<tr>
          <td><code>${esc(v.token)}</code></td>
          <td>${esc(v.label || '')}</td>
          <td><b>${esc(v.value)}</b></td>
          <td class="rp-rule">${esc(v.rule || '')}</td>
        </tr>`);
        tb.appendChild(tr);
      });
      return box;
    }

    /* ---------------- 渲染 ---------------- */

    /** 区域快捷栏：系统管理员 / 顶级汇总单位用户可见，点选后即时重算报告 */
    function quickBar() {
      if (!canGroups()) return null;
      const bar = h('<div class="rp-quick card"><div class="card-b" style="padding:10px 14px">'
        + '<div class="rp-quick-h"><span class="rp-quick-t">统计范围快捷选择</span>'
        + '<span class="muted" style="font-size:11.5px">（点选后报告实时更新；自定义可勾选任意单位）</span></div>'
        + '<div class="rp-quick-btns"></div>'
        + '<div class="rp-quick-custom" style="display:none"></div>'
        + '</div></div>');
      const btns = $('.rp-quick-btns', bar);

      const mkBtn = (key, label, cls) => {
        const b = h(`<button type="button" class="btn sm rp-gbtn ${key === activeKey ? 'on' : ''} ${cls || ''}">${esc(label)}</button>`);
        on(b, 'click', () => {
          activeKey = (activeKey === key) ? null : key; // 再点一次取消，回到单位树口径
          customOpen = (activeKey === 'custom');
          refreshQuick();  // 高亮 / 面板显隐变了，重建快捷栏
          refreshSide();   // 右侧组名高亮同步
          load();
        });
        btns.appendChild(b);
        return b;
      };

      const allBtn = h('<button type="button" class="btn sm rp-gbtn">全部 / 单位树</button>');
      if (!activeKey) allBtn.classList.add('on');
      on(allBtn, 'click', () => { activeKey = null; customOpen = false; customUnits = []; refreshQuick(); refreshSide(); load(); });
      btns.appendChild(allBtn);

      REPORT_GROUPS.forEach((g) => mkBtn(g.key, g.label));
      const customBtn = mkBtn('custom', '自定义', 'rp-gbtn-custom');

      // 自定义复选面板：列出当前可见的全部单位（用简称显示），勾选后即时生效
      const panel = $('.rp-quick-custom', bar);
      panel.style.display = activeKey === 'custom' && customOpen ? '' : 'none';
      if (activeKey === 'custom') {
        clear(panel);
        const listBox = h('<div class="rp-custom-list"></div>');
        const units = Scope.units || [];
        const shortOf = (full) => Scope.shortNames[full] || full;
        units.forEach((u) => {
          const on0 = customUnits.indexOf(u) >= 0;
          const lab = h(`<label class="rp-custom-i ${on0 ? 'on' : ''}"><input type="checkbox" ${on0 ? 'checked' : ''}><span>${esc(shortOf(u))}</span></label>`);
          const ck = $('input', lab);
          on(ck, 'change', () => {
            if (ck.checked) { if (customUnits.indexOf(u) < 0) customUnits.push(u); }
            else customUnits = customUnits.filter((x) => x !== u);
            lab.classList.toggle('on', ck.checked);
            load();
          });
          listBox.appendChild(lab);
        });
        const ops = h('<div class="rp-custom-ops"><span class="link" data-a="all">全选</span><span class="link" data-a="none">清空</span></div>');
        $$('[data-a]', ops).forEach((el) => on(el, 'click', () => {
          customUnits = el.dataset.a === 'all' ? units.slice() : [];
          refreshQuick();  // 需要同步刷新复选框勾选态
          load();
        }));
        panel.appendChild(ops);
        panel.appendChild(listBox);
      }
      return bar;
    }

    /** 右侧区域组单位一览（系统管理员 / 顶级单位用户可见）：列出各组实际包含的单位，点组名与快捷按钮联动 */
    function groupSidebar() {
      const side = h('<div class="rp-groups card">'
        + '<div class="card-h"><h3>区域组包含单位</h3></div>'
        + '<div class="card-b rp-groups-b"></div></div>');
      const body = $('.rp-groups-b', side);
      body.appendChild(h('<div class="rp-groups-tip">共 ' + REPORT_GROUPS.length
        + ' 个区域组，按当前单位树反查；点击组名可切换报告统计范围。</div>'));
      const shortOf = (full) => Scope.shortNames[full] || full;
      REPORT_GROUPS.forEach((g) => {
        const units = resolveGroupUnits(g.short);
        const sec = h('<div class="rp-group-sec"></div>');
        const title = h('<div class="rp-group-title' + (g.key === activeKey ? ' on' : '') + '">'
          + '<span class="rp-group-caret">▾</span>'
          + '<span class="rp-group-name">' + esc(g.label) + '</span>'
          + '<span class="rp-group-num">' + units.length + ' 处</span></div>');
        on(title, 'click', () => {
          activeKey = (activeKey === g.key) ? null : g.key;
          customOpen = false;
          refreshQuick();
          refreshSide();
          load();
        });
        sec.appendChild(title);
        const list = h('<div class="rp-group-units"></div>');
        units.forEach((u) => list.appendChild(h('<span class="rp-group-unit">' + esc(shortOf(u)) + '</span>')));
        const missing = g.short.filter((s) => {
          const want = String(s).trim();
          return !units.some((u) => shortOf(u) === want || shortOf(u) === want + '局'
            || u === want || u === want + '局');
        });
        if (missing.length) {
          list.appendChild(h('<span class="rp-group-unit none">未匹配：' + esc(missing.join('、')) + '</span>'));
        }
        if (!units.length && !missing.length) {
          list.appendChild(h('<span class="rp-group-unit none">（当前单位树无此组单位）</span>'));
        }
        sec.appendChild(list);
        body.appendChild(sec);
      });
      return side;
    }

    function draw() {
      clear(reportHost);
      reportHost.appendChild(toolbar());

      if (!data.total && !(data.meta && data.meta.total)) {
        // 空数据也给正文，避免整页空白
      }

      const body = h('<div class="card rp-doc"><div class="card-b" id="rp-body"></div></div>');
      $('#rp-body', body).innerHTML = data.html;
      reportHost.appendChild(body);

      if (ruleOpen) reportHost.appendChild(ruleTable());

      if (data.missing && data.missing.length) {
        reportHost.appendChild(h(`<div class="set-note warn" style="margin-top:10px">
          以下占位符未匹配到汇总规则，已显示为「—」：${esc(data.missing.join('、'))}
        </div>`));
      }
    }

    refreshQuick();
    refreshSide();
    load();
  },

  leave() { /* 报告页无外部资源需释放 */ },
};
