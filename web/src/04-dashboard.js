'use strict';
/* ============================================================
 *  dashboard —— 数据看板
 * ============================================================ */

/** 大面积折算成万/亿㎡，避免环形图中心文字溢出 */
function areaCompact(v) {
  const n = Number(v) || 0;
  const abs = Math.abs(n);
  if (abs >= 1e8) return (n / 1e8).toFixed(2) + '亿';
  if (abs >= 1e4) return (n / 1e4).toFixed(2) + '万';
  return fmt.area(n);
}

/** 分布图统一口径：占比按「产权面积」，不是处数。
 *  后端 groupBy 已给出各分组 SUM(area)；把面积作为图表 value，
 *  环形扇区、图例百分比、中心合计便都是面积口径；面积为空/负数按 0 计。
 *  count 只用于图例与说明行，按面积降序展示。 */
function areaItems(rows, colorMap) {
  return (rows || []).map((x, i) => ({
    name: String(x.name),
    value: Math.max(0, Number(x.area) || 0),
    area: Number(x.area) || 0,
    count: Number(x.count) || 0,
    color: colorOf(colorMap || {}, String(x.name), i),
  })).sort((a, b) => b.value - a.value || b.count - a.count);
}

/** 图例整句：名称XX处，XXX㎡，XX%（百分比按面积） */
function areaLegendLine(it, pct) {
  return `${fmt.cut(it.name, 10)}${fmt.n(it.count)}处，${fmt.area(it.area)}㎡，${pct}`;
}

/** 卡片底部口径说明 */
function areaNoteText(items) {
  const area = items.reduce((s, it) => s + it.value, 0);
  const count = items.reduce((s, it) => s + it.count, 0);
  return area
    ? `占比按产权面积计算 · 合计 ${fmt.area(area)} ㎡ · ${fmt.n(count)} 处资产`
    : '未录入产权面积，无法按面积计算占比';
}

/** 资产用途分布：条形与排序都按面积；左列「名称XX处」、右列「XXX㎡」 */
function purposeAreaItems(rows) {
  return areaItems(rows, {}).map((it, i) => Object.assign({}, it, {
    color: PALETTE[(i + 3) % PALETTE.length],
  }));
}

/** 按面积口径的环形分布卡片：资产分类 / 使用状态共用 */
function areaDonutCard(title, rows, colorMap) {
  const items = areaItems(rows, colorMap);
  const sum = items.reduce((s, it) => s + it.value, 0);
  const body = h('<div></div>');
  body.appendChild(chartDonut(items, {
    centerValue: `${areaCompact(sum)}㎡`,
    centerLabel: '产权面积合计',
    valueFn: (it) => `${fmt.area(it.value)} ㎡`,
  }));
  body.appendChild(chartLegend(items, null, { oneLine: areaLegendLine }));
  body.appendChild(h(`<div class="muted" style="font-size:11px;line-height:1.6;margin-top:6px">${esc(areaNoteText(items))}</div>`));
  return cardBox(title, body);
}

Pages.dashboard = {
  title: '数据看板',
  render(root) {
    const wrap = h('<div></div>');
    const shimmer = h('<div class="empty">正在加载统计数据…</div>');
    wrap.appendChild(shimmer);
    root.appendChild(wrap);

    const refresh = h('<button class="btn sm">↻ 刷新</button>');
    on(refresh, 'click', () => load());

    async function load() {
      clear(wrap);
      wrap.appendChild(h('<div class="empty">正在加载统计数据…</div>'));
      let s;
      try {
        s = await API.getQ('/api/stats', Scope.params());
      } catch (e) {
        clear(wrap);
        wrap.appendChild(h(`<div class="empty"><div class="ic">⚠</div><div>${esc(e.message)}</div></div>`));
        return;
      }
      clear(wrap);
      wrap.appendChild(refresh);

      /* ---- 核心指标 ---- */
      const kpis = h('<div class="kpis"></div>');
      kpis.appendChild(kpiCard('资产总数', fmt.n(s.total) + ' <span style="font-size:13px;font-weight:400;color:#8b93a7">处</span>',
        `覆盖 ${s.byUnit.length} 个单位 · 办公面积 ${fmt.area(s.totalOfficeArea)} ㎡`));
      kpis.appendChild(kpiCard('产权面积合计', fmt.area(s.totalArea) + ' <span style="font-size:13px;font-weight:400;color:#8b93a7">㎡</span>',
        `其中办公用房 ${fmt.area(s.totalOfficeArea)} ㎡ · 已登记在岗人数 ${fmt.n(s.totalStaff)} 人`));
      /* 资产原值合计：统一按万元统计（与「分类汇总」表口径一致） */
      kpis.appendChild(kpiCard('资产原值合计（万元）', `<span style="font-size:19px">${fmt.moneyPlain((Number(s.totalValue) || 0) / 1e4)}</span>`,
        `均单处 ${s.total ? fmt.moneyPlain(s.totalValue / s.total / 1e4) + ' 万元' : '-'}`));
      const gp = s.geoMarked + s.geoUnmarked ? fmt.pct(s.geoMarked, s.total) : '0%';
      kpis.appendChild(kpiCard('地图标注进度', gp,
        `已标注 ${s.geoMarked} 处 · 待标注 ${s.geoUnmarked} 处`, '⊕'));
      wrap.appendChild(kpis);

      /* ---- 二级指标 ---- */
      const mini = h('<div class="mini-kpis"></div>');
      mini.appendChild(miniStat('有产权', fmt.n(s.titled), 'var(--ok)'));
      mini.appendChild(miniStat('无产权', fmt.n(s.untitled), 'var(--warn)'));
      mini.appendChild(miniStat('闲置资产', fmt.n(s.idleCount), 'var(--danger)'));
      mini.appendChild(miniStat('出租出借', fmt.n(s.rentCount), 'var(--brand)'));
      mini.appendChild(miniStat('租入借入', fmt.n(s.leaseCount), 'var(--info)'));
      mini.appendChild(miniStat('年出租收益', fmt.money(s.rentIncome), 'var(--ok)'));
      wrap.appendChild(mini);

      /* ---- 分类 / 状态 ---- */
      const grid1 = h('<div class="chart-grid"></div>');

      /* 资产分类 / 使用状态：两张环形图统一按产权面积计算比例 */
      grid1.appendChild(areaDonutCard('资产分类分布（按面积）', s.byCategory, CAT_COLOR));
      grid1.appendChild(areaDonutCard('使用状态分布（按面积）', s.byUseStatus, STATUS_COLOR));

      const unitItems = s.byUseUnit.slice(0, 12).map((x, i) => ({ name: x.name, value: x.count, area: x.area, color: PALETTE[i % PALETTE.length] }));
      grid1.appendChild(cardBox('使用单位分布（前 12）', chartBars(unitItems, { textFn: (it) => `${it.value} 处` })));

      /* 资产用途分布：条长按面积、按面积降序，左列「名称XX处」、右列「XXX㎡」 */
      const purposeItems = purposeAreaItems(s.byPurpose);
      grid1.appendChild(cardBox('资产用途分布（按面积）', chartBars(purposeItems, {
        cls: 'area-bars',
        nameFn: (it) => `${fmt.cut(it.name, 10)}${fmt.n(it.count)}处`,
        textFn: (it) => `${fmt.area(it.area)}㎡`,
      })));

      wrap.appendChild(grid1);
      wrap.appendChild(h('<div style="height:12px"></div>'));

      /* ---- 房龄 / 区域 / 产权形式 ---- */
      const grid2 = h('<div class="chart-grid c3"></div>');
      const ageItems = s.byAge.map((x, i) => ({ name: x.name, value: x.count, color: ['#12a670', '#3b9ae1', '#2159d6', '#d98700', '#d92d20'][i] }));
      grid2.appendChild(cardBox('房龄分布', chartColumns(ageItems, { height: 210 })));

      const distItems = s.byDistrict.slice(0, 8).map((x, i) => ({ name: x.name, value: x.count, area: x.area, color: PALETTE[(i + 5) % PALETTE.length] }));
      grid2.appendChild(cardBox('区域分布', chartBars(distItems, { textFn: (it) => `${fmt.area(it.area)}㎡` })));

      const tfItems = s.byTitleForm.slice(0, 8).map((x, i) => ({ name: x.name, value: x.count, color: PALETTE[(i + 1) % PALETTE.length] }));
      grid2.appendChild(cardBox('产权形式分布', chartBars(tfItems, { textFn: (it) => `${it.value} 处` })));
      wrap.appendChild(grid2);

      wrap.appendChild(h('<div style="height:12px"></div>'));

      /* ---- 明细 ---- */
      const grid3 = h('<div class="chart-grid"></div>');

      // 分类×产权交叉表
      const tbl = h(`<table class="tbl"><thead><tr>
        <th>资产分类</th><th class="right">数量</th><th class="right">面积(㎡)</th>
        <th class="right">原值（万元）</th><th class="right">数量占比</th><th class="right" style="width:100px">面积占比</th>
      </tr></thead><tbody></tbody></table>`);
      const tb = $('tbody', tbl);
      s.byCategory.forEach((x, i) => {
        tb.appendChild(h(`<tr>
          <td><span class="dot" style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${colorOf(CAT_COLOR, x.name, i)};margin-right:6px"></span>${esc(x.name)}</td>
          <td class="right mono">${fmt.n(x.count)}</td>
          <td class="right mono">${fmt.area(x.area)}</td>
          <td class="right mono">${fmt.moneyPlain((Number(x.value) || 0) / 1e4)}</td>
          <td class="right mono">${fmt.pct(x.count, s.total)}</td>
          <td class="right mono">${fmt.pct(x.area, s.totalArea)}</td>
        </tr>`));
      });
      grid3.appendChild(h('<div class="card"><div class="card-h"><h3>分类汇总</h3></div><div class="card-b tight"><div class="tbl-wrap"></div></div></div>'));
      $('.tbl-wrap', grid3.lastChild).appendChild(tbl);

      // 最近更新
      const rc = h('<div class="card"><div class="card-h"><h3>最近更新</h3></div><div class="card-b tight"></div></div>');
      const ul = h('<table class="tbl"><tbody></tbody></table>');
      const ub = $('tbody', ul);
      (s.recent || []).forEach((r) => {
        ub.appendChild(h(`<tr>
          <td><div class="ellip" style="max-width:260px">${esc(r.name || '未命名')}</div>
              <div class="muted" style="font-size:11.5px">${esc(r.unit || '')}</div></td>
          <td class="right nowrap muted" style="width:150px">${esc(fmt.rel(r.updatedAt))}
              <div style="font-size:11.5px">${esc(r.updatedBy || '')}</div></td>
        </tr>`));
      });
      if (!(s.recent || []).length) ub.appendChild(h('<tr><td class="muted">暂无记录</td></tr>'));
      $('.card-b', rc).appendChild(ul);
      grid3.appendChild(rc);

      wrap.appendChild(grid3);

      wrap.appendChild(h('<div style="height:12px"></div>'));
      // 数据变化：与「分类汇总」同一套卡片 / 表格风格，展示待审批、通过与拒绝的变更申请
      wrap.appendChild(Approval.dashboardCard(Scope.params(), () => load()));
    }

    load();
  },
};
