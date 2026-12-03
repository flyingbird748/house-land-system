'use strict';
/**
 * 数据看板「资产分类分布 / 使用状态分布」口径回归（纯 Node + 最小 DOM 桩）。
 *
 * 规则（2026-11-14）：两张环形图统一按「产权面积」计算比例，
 * 图例整句写成「名称XX处，XXX㎡，XX%」，其中 XX% 是面积占比。
 * 旧版把 count 当作图表 value，扇区与百分比都是处数占比，图例却写面积。
 *
 * 运行：node tools/dashboard-area-test.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const CHARTS = path.join(ROOT, 'web', 'src', '03-charts.js');
const DASH = path.join(ROOT, 'web', 'src', '04-dashboard.js');
const HTML = path.join(ROOT, 'web', 'index.html');

let pass = 0, fail = 0;
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function near(a, b, tol, msg) { ok(Math.abs(a - b) <= (tol || 1e-6), msg + ' (got ' + a + ', want ' + b + ')'); }
function step(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' —— ' + e.message); }
}

/* ---------------- 最小 DOM 桩 ---------------- */
function makeEl(tag) {
  const el = {
    tagName: tag, attrs: {}, children: [], style: {}, dataset: {},
    textContent: '', innerHTML: '', _html: '',
    appendChild(c) { el.children.push(c); return c; },
    insertBefore(c) { el.children.unshift(c); return c; },
    setAttribute(k, v) { el.attrs[k] = String(v); },
    getAttribute(k) { return el.attrs[k]; },
  };
  return el;
}

const fmt = {
  n(v, digits) {
    if (v === null || v === undefined || v === '') return '-';
    const num = Number(v);
    if (!Number.isFinite(num)) return String(v);
    return num.toLocaleString('zh-CN', { minimumFractionDigits: digits || 0, maximumFractionDigits: digits === undefined ? 2 : digits });
  },
  area(v) {
    if (v === null || v === undefined || v === '') return '-';
    const num = Number(v);
    if (!Number.isFinite(num)) return String(v);
    return (Math.round(num * 100) / 100).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
  },
  money(v) { return String(Number(v) || 0); },
  moneyPlain(v) { return (Number(v) || 0).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); },
  pct(a, b) { return b ? (Math.round((a / b) * 1000) / 10) + '%' : '0%'; },
  cut(s, n) { const t = String(s == null ? '' : s); return t.length > n ? t.slice(0, n) + '…' : t; },
};

const PALETTE = ['#2159d6', '#12a670', '#d98700', '#8b5cf6', '#0b8ec9', '#d92d20', '#0f9b8e', '#e0669b', '#6b7280', '#4a7c3f'];
const STATUS_COLOR = { 自用: '#12a670', 出租: '#0b8ec9', 出借: '#8b5cf6', 借用: '#d98700', 闲置: '#d92d20', 已拆除: '#6b7280', 其他: '#6b7280', 未填写: '#b3bac9' };
const CAT_COLOR = { 住宅: '#12a670', 办公用房: '#2159d6', 其他用房: '#8b5cf6' };

const sandbox = {
  console,
  fmt, PALETTE, STATUS_COLOR, CAT_COLOR,
  colorOf(map, key, i) { return map[key] || PALETTE[(i || 0) % PALETTE.length]; },
  esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); },
  h(html) { const e = makeEl('div'); e._html = String(html); return e; },
  on() {}, clear() {}, $() { return null; },
  Pages: {}, API: {}, Scope: {},
  document: {
    createElementNS(ns, tag) { return makeEl(tag); },
    createElement(tag) { return makeEl(tag); },
  },
};
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(CHARTS, 'utf8'), sandbox, { filename: '03-charts.js' });
vm.runInContext(fs.readFileSync(DASH, 'utf8'), sandbox, { filename: '04-dashboard.js' });

const chartDonut = vm.runInContext('chartDonut', sandbox);
const chartLegend = vm.runInContext('chartLegend', sandbox);
const chartBars = vm.runInContext('chartBars', sandbox);
const chartColumns = vm.runInContext('chartColumns', sandbox);
const areaItems = vm.runInContext('areaItems', sandbox);
const areaLegendLine = vm.runInContext('areaLegendLine', sandbox);
const areaNoteText = vm.runInContext('areaNoteText', sandbox);
const areaCompact = vm.runInContext('areaCompact', sandbox);
const purposeAreaItems = vm.runInContext('purposeAreaItems', sandbox);
const chartSrc = fs.readFileSync(CHARTS, 'utf8');
const dashSrc = fs.readFileSync(DASH, 'utf8');
const cssSrc = fs.readFileSync(path.join(ROOT, 'web', 'src', 'styles.css'), 'utf8');
const htmlSrc = fs.existsSync(HTML) ? fs.readFileSync(HTML, 'utf8') : '';

/* 后端 groupBy 的真实返回形状：name / count / area / value */
const ROWS = [
  { name: '自用', count: 10, area: 100, value: 1000 },
  { name: '出租', count: 2, area: 900, value: 2000 },
  { name: '闲置', count: 1, area: 0, value: 0 },
  { name: '未填写', count: 1, area: null, value: 0 },
];
const CROWS = [
  { name: '住宅', count: 3, area: 700, value: 1000 },
  { name: '办公用房', count: 10, area: 300, value: 2000 },
];
const PROWS = [
  { name: '办公用房', count: 3, area: 700, value: 100000 },
  { name: '其他', count: 10, area: 300, value: 50000 },
];

console.log('数据看板：分类 / 状态 / 用途「按面积统一口径 + 指定表述」回归\n');

step('源码：两张卡片共用 areaDonutCard，标题都标注按面积', () => {
  ok(dashSrc.includes("areaDonutCard('资产分类分布（按面积）', s.byCategory, CAT_COLOR)"), '分类卡片未统一');
  ok(dashSrc.includes("areaDonutCard('使用状态分布（按面积）', s.byUseStatus, STATUS_COLOR)"), '状态卡片未统一');
  ok(!dashSrc.includes('const catItems = s.byCategory.map'), '仍残留按 count 构造分类数据');
  ok(!dashSrc.includes('const stItems ='), '仍残留内联状态数据构造');
});

step('源码：四个公共函数齐备，旧 statusAreaItems 已移除', () => {
  ['function areaItems(', 'function areaLegendLine(', 'function areaNoteText(', 'function areaDonutCard('].forEach((f) => {
    ok(dashSrc.includes(f), '缺少 ' + f);
  });
  ok(!dashSrc.includes('function statusAreaItems('), '旧的专用函数未清理');
});

step('源码：中心值、tooltip、口径说明与零面积兜底', () => {
  ok(dashSrc.includes('centerValue: `${areaCompact(sum)}㎡`'), '中心仍显示处数');
  ok(dashSrc.includes("centerLabel: '产权面积合计'"), '中心标签未改');
  ok(dashSrc.includes('valueFn: (it) => `${fmt.area(it.value)} ㎡`'), '缺少面积 tooltip');
  ok(dashSrc.includes('占比按产权面积计算'), '缺少口径说明');
  ok(dashSrc.includes('未录入产权面积，无法按面积计算占比'), '缺少零面积兜底提示');
  ok(chartSrc.includes('o.valueFn ? o.valueFn(it) : v'), 'chartDonut 未支持 valueFn');
});

step('源码：图表库支持 oneLine 整句图例与中心字号自适应', () => {
  ok(chartSrc.includes('function chartLegend(items, unitFn, opts)'), 'chartLegend 未支持 opts');
  ok(chartSrc.includes('o.oneLine(it, pct)'), '未渲染整句图例');
  ok(chartSrc.includes('centerFont'), 'chartDonut 缺少 centerFont');
  ok(chartSrc.includes("'font-size': centerFont"), '中心字号未应用');
});

step('数据源：value = 面积，count 保留，按面积降序', () => {
  const items = areaItems(ROWS, STATUS_COLOR);
  ok(items.length === 4, '分组数不对');
  ok(items[0].name === '出租' && items[0].value === 900, '面积最大应排第一');
  ok(items[1].name === '自用' && items[1].value === 100, '面积第二应排第二');
  ok(items[0].count === 2 && items[1].count === 10, 'count 应原样保留');
  ok(items[2].value === 0 && items[3].value === 0, '面积为空/0 应归零');
  near(items.reduce((s, it) => s + it.value, 0), 1000, 0, '面积合计');
});

step('数据源：颜色由传入的色表决定（分类用 CAT_COLOR，状态用 STATUS_COLOR）', () => {
  const st = areaItems(ROWS, STATUS_COLOR);
  ok(st[0].color === STATUS_COLOR['出租'] && st[1].color === STATUS_COLOR['自用'], '状态颜色错');
  const cat = areaItems(CROWS, CAT_COLOR);
  ok(cat[0].color === CAT_COLOR['住宅'] && cat[1].color === CAT_COLOR['办公用房'], '分类颜色错');
});

step('图例整句格式：住宅3处，700㎡，70%（面积口径，不是处数口径）', () => {
  const cat = areaItems(CROWS, CAT_COLOR);
  const total = cat.reduce((s, it) => s + it.value, 0);
  ok(areaLegendLine(cat[0], fmt.pct(cat[0].value, total)) === '住宅3处，700㎡，70%', areaLegendLine(cat[0], fmt.pct(cat[0].value, total)));
  ok(areaLegendLine(cat[1], fmt.pct(cat[1].value, total)) === '办公用房10处，300㎡，30%', areaLegendLine(cat[1], fmt.pct(cat[1].value, total)));
  ok(areaLegendLine(cat[0], '23.1%') === '住宅3处，700㎡，23.1%', '百分比应原样采用传入值');
});

step('面积紧凑显示：万 / 亿 / 原值三档', () => {
  ok(areaCompact(1000) === '1,000', '1000 应显示 1,000');
  ok(areaCompact(123456) === '12.35万', '应折成万㎡');
  ok(areaCompact(123456789) === '1.23亿', '应折成亿㎡');
  ok(areaCompact(null) === '0', '空值应为 0');
});

let donut, legend;
const items = areaItems(ROWS, STATUS_COLOR);
const stAreaTotal = items.reduce((s, it) => s + it.value, 0);
const opts = {
  centerValue: `${areaCompact(stAreaTotal)}㎡`,
  centerLabel: '产权面积合计',
  valueFn: (it) => `${fmt.area(it.value)} ㎡`,
};

step('环形图：扇区长度按面积（900 : 100 = 90% : 10%）', () => {
  donut = chartDonut(items, opts);
  const arcs = donut.children.filter((c) => c.tagName === 'circle' && c.attrs['stroke-dasharray']);
  ok(arcs.length === 2, '面积为 0 的分组不应画扇区，实际 ' + arcs.length);
  const C = 2 * Math.PI * 68;
  const len0 = parseFloat(arcs[0].attrs['stroke-dasharray']);
  const len1 = parseFloat(arcs[1].attrs['stroke-dasharray']);
  near(len0 / C, 0.9, 1e-9, '出租扇区占比');
  near(len1 / C, 0.1, 1e-9, '自用扇区占比');
  near(parseFloat(arcs[1].attrs['stroke-dashoffset']), -len0, 1e-9, '第二段起始偏移');
});

step('环形图：tooltip 显示面积（㎡），不是处数', () => {
  const arcs = donut.children.filter((c) => c.tagName === 'circle' && c.attrs['stroke-dasharray']);
  ok(arcs[0].children[0].textContent === '出租: 900 ㎡', arcs[0].children[0].textContent);
  ok(arcs[1].children[0].textContent === '自用: 100 ㎡', arcs[1].children[0].textContent);
  ok(!/出租: 2$|自用: 10$/.test(arcs[0].children[0].textContent + arcs[1].children[0].textContent), 'tooltip 仍是处数');
});

step('环形图：中心显示面积合计，超长文字自动缩字号', () => {
  const texts = donut.children.filter((c) => c.tagName === 'text');
  ok(texts.length === 2, '中心文字数量不对');
  ok(texts[0].textContent === '1,000㎡', texts[0].textContent);
  ok(texts[0].attrs['font-size'] === '22', '短中心值字号应为 22');
  ok(texts[1].textContent === '产权面积合计', '中心标签不对');
  const d = chartDonut(items, Object.assign({}, opts, { centerValue: '1,234,567.89㎡' }));
  ok(d.children.filter((c) => c.tagName === 'text')[0].attrs['font-size'] === '15', '长文本应缩到 15');
});

step('图例 oneLine：整句含处数、面积、面积占比，无旧口径百分比', () => {
  legend = chartLegend(items, null, { oneLine: areaLegendLine });
  const rows = legend.children.map((c) => c._html);
  ok(rows.length === 4, '图例条目数不对');
  ok(rows[0].includes('出租2处，900㎡，90%'), rows[0]);
  ok(rows[1].includes('自用10处，100㎡，10%'), rows[1]);
  ok(!rows.some((r) => /14\.3%|71\.4%/.test(r)), '仍出现按处数算的旧百分比');
  ok(rows[0].includes('class="dot"'), '整句模式仍应保留色点');
});

step('图例 oneLine：零面积分组显示 0处相关数值与 0%，不产生 NaN', () => {
  const rows = legend.children.map((c) => c._html);
  ok(rows[2].includes('0㎡，0%') && rows[3].includes('0㎡，0%'), '零面积行格式不对');
  ok(rows.every((r) => !/NaN|Infinity/.test(r)), '图例出现 NaN/Infinity');
});

step('图例默认三段式仍可用（其它卡片不受 oneLine 改动影响）', () => {
  const def = chartLegend(items, (it) => `${fmt.area(it.area)}㎡`);
  const rows = def.children.map((c) => c._html);
  ok(rows[0].includes('900㎡ · 90%'), rows[0]);
  ok(rows[0].includes('class="muted"'), '三段式缺少数值段');
});

step('说明行：有面积写明合计与总处数，全零时给兜底提示', () => {
  ok(areaNoteText(items) === '占比按产权面积计算 · 合计 1,000 ㎡ · 14 处资产', areaNoteText(items));
  const zero = areaItems([{ name: '自用', count: 3, area: null }], STATUS_COLOR);
  ok(areaNoteText(zero) === '未录入产权面积，无法按面积计算占比', areaNoteText(zero));
});

step('零面积兜底：全部未录面积时不画扇区、不出现 NaN', () => {
  const z = areaItems([{ name: '自用', count: 3, area: null }, { name: '出租', count: 1, area: 0 }], STATUS_COLOR);
  const d = chartDonut(z, { centerValue: '0㎡', valueFn: (it) => `${fmt.area(it.value)} ㎡` });
  ok(d.children.filter((c) => c.tagName === 'circle' && c.attrs['stroke-dasharray']).length === 0, '全零不应画扇区');
  const lg = chartLegend(z, null, { oneLine: areaLegendLine });
  ok(lg.children.every((c) => !/NaN|Infinity/.test(c._html)), '图例出现 NaN/Infinity');
});

step('整卡渲染：分类 / 状态两张卡片口径与文字完全一致', () => {
  // 只替换 cardBox 的外壳，其余全部走真实 04-dashboard.js / 03-charts.js 代码
  vm.runInContext('cardBox = function (title, body) { const c = h("<div class=card></div>"); c._title = title; if (body) c.appendChild(body); return c; };', sandbox);
  const areaDonutCard = vm.runInContext('areaDonutCard', sandbox);
  const catCard = areaDonutCard('资产分类分布（按面积）', CROWS, CAT_COLOR);
  const stCard = areaDonutCard('使用状态分布（按面积）', ROWS, STATUS_COLOR);
  [catCard, stCard].forEach((card) => {
    const body = card.children[0];
    ok(body.children.length === 3, '卡片应含环形图、图例、说明行三段');
    ok(body.children[0].tagName === 'svg', '第一段应为环形图 SVG');
    ok(body.children[2]._html.includes('占比按产权面积计算'), '缺少口径说明行');
  });
  const catLegend = catCard.children[0].children[1].children.map((c) => c._html);
  ok(catLegend[0].includes('住宅3处，700㎡，70%'), catLegend[0]);
  ok(catLegend[1].includes('办公用房10处，300㎡，30%'), catLegend[1]);
  const catCenter = catCard.children[0].children[0].children.filter((c) => c.tagName === 'text')[0];
  ok(catCenter.textContent === '1,000㎡', '分类卡片中心应为面积合计');
  ok(catCard._title === '资产分类分布（按面积）' && stCard._title === '使用状态分布（按面积）', '卡片标题不对');
});

step('源码：资产用途分布改用 purposeAreaItems 与三段式行', () => {
  ok(dashSrc.includes('const purposeItems = purposeAreaItems(s.byPurpose);'), '用途仍按处数构造');
  ok(dashSrc.includes("cardBox('资产用途分布（按面积）'"), '用途卡片标题未标注按面积');
  ok(dashSrc.includes("cls: 'area-bars'"), '缺少 area-bars 样式类');
  ok(dashSrc.includes('nameFn: (it) => `${fmt.cut(it.name, 10)}${fmt.n(it.count)}处`'), '左列不是「名称XX处」');
  ok(dashSrc.includes('textFn: (it) => `${fmt.area(it.area)}㎡`'), '右列不是「XXX㎡」');
  ok(!/const purposeItems = s\.byPurpose\.map/.test(dashSrc), '仍残留按 count 构造用途数据');
});

step('源码/CSS：chartBars 支持 nameFn/cls，默认行为不变，列宽已加宽', () => {
  ok(chartSrc.includes('function chartBars(items, opts)'), 'chartBars 签名被改');
  ok(chartSrc.includes("const wrap = h(`<div class=\"bars ${o.cls || ''}\"></div>`);"), '缺少 cls 支持');
  ok(chartSrc.includes('const nm = o.nameFn ? o.nameFn(it) : fmt.cut(it.name, 14);'), '缺少 nameFn 支持');
  ok(chartSrc.includes('fmt.cut(it.name, 14)'), '默认名称截断被移除');
  ok(cssSrc.includes('.bars.area-bars .bar-row { grid-template-columns: 168px 1fr 104px; }'), '缺少专用列宽');
});

step('用途数据源：条长与排序按面积，颜色按面积排序后的索引', () => {
  const p = purposeAreaItems(PROWS);
  ok(p.length === 2, '分组数不对');
  ok(p[0].name === '办公用房' && p[0].value === 700, '面积最大应排第一');
  ok(p[1].name === '其他' && p[1].value === 300, '面积第二应排第二');
  ok(p[0].count === 3 && p[1].count === 10, 'count 应原样保留');
  ok(p[0].color === PALETTE[3] && p[1].color === PALETTE[4], '颜色应按排序后索引 (i+3)');
});

step('条形图渲染：办公用房3处 / 条形 / 700㎡，条长按面积 100% : 42.9%', () => {
  const p = purposeAreaItems(PROWS);
  const wrap = chartBars(p, {
    cls: 'area-bars',
    nameFn: (it) => `${fmt.cut(it.name, 10)}${fmt.n(it.count)}处`,
    textFn: (it) => `${fmt.area(it.area)}㎡`,
  });
  ok(wrap._html.includes('class="bars area-bars"'), '未应用 area-bars 类');
  const rows = wrap.children.map((c) => c._html);
  ok(rows.length === 2, '行数不对');
  ok(rows[0].includes('办公用房3处') && rows[0].includes('700㎡'), rows[0]);
  ok(rows[1].includes('其他10处') && rows[1].includes('300㎡'), rows[1]);
  ok(!rows[0].includes('3 处') && !rows[0].includes('23.1%'), '仍出现处数口径数值');
  const w = (r) => parseFloat((r.match(/width:([\d.]+)%/) || [])[1]);
  near(w(rows[0]), 100, 1e-6, '第一行条长');
  near(w(rows[1]), 300 / 700 * 100, 1e-6, '第二行条长');
});

step('条形图默认模式不变（使用单位 / 区域分布不受影响）', () => {
  const def = chartBars([{ name: '甲单位', value: 10, color: '#2159d6' }], { textFn: (it) => `${it.value} 处` });
  ok(!def._html.includes('area-bars'), '默认不应带 area-bars');
  ok(def.children[0]._html.includes('甲单位') && def.children[0]._html.includes('10 处'), '默认行文字被改');
});

step('源码：房龄柱状图字号调大并加宽留白', () => {
  ok(chartSrc.includes('const padL = 42, padR = 8, padT = 20, padB = 34;'), '留白未调整');
  ok(chartSrc.includes("'font-size': 12, fill: '#8b93a7'"), 'Y 轴刻度字号未调大');
  ok((chartSrc.match(/'font-size': 12\.5, fill: '#5b6478'/g) || []).length === 2, '柱顶数值/X 轴标签字号未调大');
  ok(!chartSrc.includes("'font-size': 10,") && !chartSrc.includes("'font-size': 10.5"), '残留旧字号 10/10.5');
  ok(chartSrc.includes('Math.max(padT - 4, y - 6)'), '柱顶数值未做顶部防溢出');
  ok(dashSrc.includes("chartColumns(ageItems, { height: 210 })"), '房龄卡片调用被改');
});

step('柱状图渲染：所有文字 font-size ≥ 12，刻度与标签不重叠', () => {
  const svg = chartColumns([
    { name: '5年以内', value: 3 }, { name: '6-10年', value: 4 },
    { name: '11-20年', value: 4 }, { name: '21-30年', value: 2 }, { name: '30年以上', value: 1 },
  ], { height: 210 });
  const texts = svg.children.filter((c) => c.tagName === 'text');
  ok(texts.length === 15, '应有 5 个刻度 + 5 个柱顶数值 + 5 个 X 轴标签，实际 ' + texts.length);
  ok(texts.every((t) => Number(t.attrs['font-size']) >= 12), '存在小于 12 的文字');
  const itemTexts = texts.slice(5);
  const tops = itemTexts.filter((_, i) => i % 2 === 0);
  const labels = itemTexts.filter((_, i) => i % 2 === 1);
  ok(tops.length === 5 && labels.length === 5, '柱顶数值/X 轴标签数量不对');
  ok(labels.every((t) => Number(t.attrs.y) >= 180 && Number(t.attrs.y) <= 210), 'X 轴标签超出画布');
  ok(tops.every((t) => Number(t.attrs.y) >= 16), '柱顶数值超出顶部留白');
});

step('源码：分类汇总表原值统一万元、列名与面积占比百分比化', () => {
  ok(dashSrc.includes('<th class="right">原值（万元）</th>'), '原值表头未标万元');
  ok(dashSrc.includes('<th class="right">数量占比</th>'), '「占比」未改为「数量占比」');
  ok(dashSrc.includes('<th class="right" style="width:100px">面积占比</th>'), '面积占比表头未改右对齐');
  ok(dashSrc.includes('fmt.moneyPlain((Number(x.value) || 0) / 1e4)'), '原值未按万元换算');
  ok(dashSrc.includes('fmt.pct(x.area, s.totalArea)'), '面积占比不是真实百分比');
  ok(!dashSrc.includes('progressBar(x.area, maxArea'), '仍残留相对最大面积的进度条');
  ok(!dashSrc.includes('<th class="right">占比</th>'), '仍残留旧「占比」列名');
  ok(!dashSrc.includes('fmt.money(x.value)'), '表格原值仍用自动折算');
});

step('表格数值：万元换算与百分比口径', () => {
  const money = (Number(100000) || 0) / 1e4;
  ok(money === 10, '10 万元换算错');
  ok(fmt.pct(3, 13) === '23.1%', '数量占比应按处数');
  ok(fmt.pct(700, 1000) === '70%', '面积占比应按面积');
  ok(fmt.pct(0, 0) === '0%', '总面积为 0 时应显示 0%');
});

step('源码：KPI「资产原值合计」统一按万元，不再自动折算元/亿元', () => {
  ok(dashSrc.includes("kpiCard('资产原值合计（万元）'"), 'KPI 标签未标万元');
  ok(dashSrc.includes('fmt.moneyPlain((Number(s.totalValue) || 0) / 1e4)'), '主值未按万元换算');
  ok(dashSrc.includes("fmt.moneyPlain(s.totalValue / s.total / 1e4) + ' 万元'"), '「均单处」未按万元换算');
  ok(!dashSrc.includes('fmt.money(s.totalValue)'), 'KPI 仍残留自动折算');
  ok(dashSrc.includes("miniStat('年出租收益', fmt.money(s.rentIncome)"), '其它 mini 指标被误改');
  ok(dashSrc.includes("kpiCard('产权面积合计'"), '产权面积 KPI 被误改');
});

step('KPI 数值：20 万元、均单处 1.43 万元，空值不出现 NaN', () => {
  const total = 200000, count = 14;
  ok(fmt.moneyPlain((Number(total) || 0) / 1e4) === '20.00', '主值应为 20.00');
  ok(fmt.moneyPlain(total / count / 1e4) === '1.43', '均单处应为 1.43 万元');
  ok(fmt.moneyPlain((Number(null) || 0) / 1e4) === '0.00', '空值应为 0.00');
  ok(!/NaN|Infinity/.test(fmt.moneyPlain(undefined / 1e4)), '空值出现 NaN');
});

step('图表库：chartLegend 百分比仍由 item.value 计算（通用函数未被写死）', () => {
  ok(chartSrc.includes('fmt.pct(it.value, total)'), 'chartLegend 百分比来源被改动');
  ok(chartSrc.includes('items.reduce((s, x) => s + Math.max(0, x.value), 0)'), '图例分母不对');
});

step('后端数据契约：groupBy 返回 area（SUM(area)）', () => {
  const repo = fs.readFileSync(path.join(ROOT, 'server', 'lib', 'repo.js'), 'utf8');
  ok(/COALESCE\(SUM\([^)]*area[^)]*\), 0\) a/.test(repo), 'groupBy 未汇总面积');
  ok(repo.includes("area: Math.round(Number(r.a || 0) * 100) / 100"), 'groupBy 返回值缺 area');
});

step('前端产物 index.html 已包含统一口径代码（需先 node tools/build.js）', () => {
  ok(htmlSrc.includes('function areaDonutCard'), 'index.html 未重建或缺少新函数');
  ok(htmlSrc.includes('资产分类分布（按面积）'), 'index.html 缺少分类卡片新标题');
  ok(htmlSrc.includes('使用状态分布（按面积）'), 'index.html 缺少状态卡片新标题');
  ok(htmlSrc.includes('o.oneLine(it, pct)'), 'index.html 缺少整句图例代码');
  ok(htmlSrc.includes('资产用途分布（按面积）'), 'index.html 缺少用途卡片新标题');
  ok(htmlSrc.includes('.bars.area-bars .bar-row'), 'index.html 缺少用途专用列宽');
  ok(htmlSrc.includes('原值（万元）') && htmlSrc.includes('数量占比'), 'index.html 缺少新表头');
  ok(htmlSrc.includes('const padL = 42, padR = 8, padT = 20, padB = 34;'), 'index.html 缺少柱状图新字号布局');
  ok(htmlSrc.includes('资产原值合计（万元）'), 'index.html 缺少 KPI 万元标签');
});

step('其它卡片保持原口径，未被误改', () => {
  ok(dashSrc.includes("chartBars(unitItems, { textFn: (it) => `${it.value} 处` })"), '使用单位分布被改');
  ok(dashSrc.includes("cardBox('资产用途分布（按面积）'"), '用途卡片未按要求改');
  ok(dashSrc.includes("cardBox('区域分布'"), '区域分布被改');
  ok(dashSrc.includes("cardBox('产权形式分布'"), '产权形式分布被改');
  ok(dashSrc.includes('fmt.pct(x.count, s.total)'), '分类汇总表的处数占比列被改');
});

console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
if (fail) process.exit(2);
