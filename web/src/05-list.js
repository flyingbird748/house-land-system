'use strict';
/* ============================================================
 *  list —— 资产台账（搜索 / 筛选 / 排序 / 分页 / 批量 / 列设置）
 *  列定义覆盖源表 37 个业务字段 + 地图标注 + 系统元数据
 * ============================================================ */

const ListState = {
  q: '', category: [], useStatus: [], hasTitle: [], unit: [],
  historicalIssue: [], mixedUse: [],
  marked: [], photo: [], areaMin: '', areaMax: '',
  af: [],   // 自定义筛选规则：[{field,op,value,join}]，join 是与上一条的关系 AND/OR
  sort: 'rowNo', order: 'asc',
  page: 1, pageSize: 20,
  total: 0, rows: [], selected: new Set(),
};

/* ------------------------------ 列定义 ------------------------------ */

const COL_GROUPS = [
  { k: 'basic', t: '基础信息' },
  { k: 'title', t: '产权信息' },
  { k: 'area', t: '面积与人员' },
  { k: 'value', t: '价值与年限' },
  { k: 'usage', t: '使用与处置' },
  { k: 'geo', t: '地图标注' },
  { k: 'sys', t: '系统信息' },
];

/** 单元格默认渲染 */
function defCell(a, c) {
  const v = a[c.k];
  if (v === null || v === undefined || v === '') return '<span class="muted">-</span>';
  if (c.type === 'number') {
    if (c.money) return '<span class="mono">' + fmt.moneyPlain(v) + '</span>';
    if (c.area) return '<span class="mono">' + fmt.area(v) + '</span>';
    return '<span class="mono">' + esc(fmt.n(v)) + '</span>';
  }
  if (c.type === 'date') return '<span class="nowrap">' + esc(fmt.date(v)) + '</span>';
  const s = String(v);
  return `<div class="ellip" style="max-width:${c.w - 18}px" title="${esc(s)}">${esc(s)}</div>`;
}

/** 枚举值着色标签 */
function tagCell(a, c, map) {
  const v = a[c.k];
  if (v === null || v === undefined || v === '') return '<span class="muted">-</span>';
  const s = String(v);
  const known = { 自用: 'g', 出租: 'c', 出借: 'c', 借用: 'c', 闲置: 'r', 已拆除: 'n', 办公用房: 'b', 住宅: 'g', 周转房: 'g', 车库: 'o', 其他用房: 'n', 土地: 'n', 有产权: 'g', 无产权: 'r', 是: 'o', 否: 'n' };
  const cls = (map && map[s]) || known[s] || 'n';
  return `<span class="tag ${cls}">${esc(s)}</span>`;
}

const COL_DEFS = [
  // ---------- 基础信息 ----------
  { k: 'rowNo', t: '行次', g: 'basic', w: 58, type: 'number', right: true, sort: 'rowNo', freeze: true },
  // 资产名称：名称前的圆点按「房产性质」着色，与地图点位同色，便于台账与地图对照
  { k: 'name', t: '资产名称', g: 'basic', w: 250, sort: 'name', freeze: true, cell: (a) => {
    const pk = propertyKind(a);
    const dot = `<i class="prop-dot" style="background:${PROP_COLOR[pk]}" title="${esc(PROP_LABEL[pk])}"></i>`;
    return `<div class="ellip link" style="max-width:238px;font-weight:500" data-act="view" data-id="${a.id}" title="${esc(a.name || '')}">${dot}${esc(a.name || '未命名资产')}</div>`
      + (a.sysName ? `<div class="muted" style="font-size:11px;max-width:238px" title="${esc(a.sysName)}">${esc(fmt.cut(a.sysName, 20))}</div>` : '');
  } },
  { k: 'unit', t: '所属单位', g: 'basic', w: 180 },
  { k: 'sysName', t: '资产系统内名称', g: 'basic', w: 200 },
  { k: 'useUnit', t: '使用单位（使用人）', g: 'basic', w: 200 },
  { k: 'useStatus', t: '当前使用状态', g: 'basic', w: 100, type: 'enum', sort: 'useStatus', cell: (a) => tagCell(a, { k: 'useStatus' }) },
  { k: 'useStatusDetail', t: '详细使用状态', g: 'basic', w: 160 },
  { k: 'assetNo', t: '资产编号', g: 'basic', w: 110, mono: true },
  { k: 'category', t: '资产分类', g: 'basic', w: 92, type: 'enum', sort: 'category', cell: (a) => tagCell(a, { k: 'category' }) },
  { k: 'purpose', t: '资产用途', g: 'basic', w: 90 },
  { k: 'structure', t: '建筑结构', g: 'basic', w: 110, type: 'enum', sort: 'structure', cell: (a) => tagCell(a, { k: 'structure' }) },
  { k: 'location', t: '坐落位置', g: 'basic', w: 220 },

  // ---------- 产权信息 ----------
  { k: 'hasTitle', t: '是否有产权', g: 'title', w: 92, type: 'enum', sort: 'hasTitle', cell: (a) => tagCell(a, { k: 'hasTitle' }) },
  { k: 'titleType', t: '产权形式', g: 'title', w: 200 },
  { k: 'titleNo', t: '产权证号', g: 'title', w: 180, mono: true },
  { k: 'multiShareTitle', t: '多处共有同一证', g: 'title', w: 130, type: 'enum', cell: (a) => tagCell(a, { k: 'multiShareTitle' }) },
  { k: 'multiShareTitleNo', t: '共有产权证号', g: 'title', w: 160, mono: true },
  { k: 'splitTitle', t: '一处划分多证', g: 'title', w: 120, type: 'enum', cell: (a) => tagCell(a, { k: 'splitTitle' }) },
  { k: 'splitTitleNo', t: '分拆产权证号', g: 'title', w: 160, mono: true },

  // ---------- 面积与人员 ----------
  { k: 'area', t: '产权面积(㎡)', g: 'area', w: 104, type: 'number', area: true, right: true, sort: 'area' },
  { k: 'officeArea', t: '办公用房面积(㎡)', g: 'area', w: 128, type: 'number', area: true, right: true, sort: 'officeArea' },
  { k: 'perCapitaArea', t: '人均办公面积(㎡)', g: 'area', w: 128, type: 'number', area: true, right: true, sort: 'perCapitaArea' },
  { k: 'actualStaff', t: '实际人数', g: 'area', w: 88, type: 'number', right: true, sort: 'actualStaff' },
  { k: 'approvedStaff', t: '编制人数', g: 'area', w: 88, type: 'number', right: true, sort: 'approvedStaff' },
  { k: 'tempStaff', t: '临聘人数', g: 'area', w: 88, type: 'number', right: true, sort: 'tempStaff' },

  // ---------- 价值与年限 ----------
  { k: 'originalValue', t: '原值(元)', g: 'value', w: 130, type: 'number', money: true, right: true, sort: 'originalValue' },
  { k: 'useDate', t: '投入使用日期', g: 'value', w: 116, type: 'date', sort: 'useDate' },
  { k: 'acquireDate', t: '取得日期', g: 'value', w: 110, type: 'date', sort: 'acquireDate' },
  { k: 'age', t: '房龄(年)', g: 'value', w: 84, type: 'number', right: true, sort: 'age', cell: (a) => {
    const v = a.age;
    if (v === null || v === undefined || v === '') return '<span class="muted">-</span>';
    return `<span class="mono" title="根据「取得日期」按当前时间自动计算，随年份自动更新">${esc(fmt.n(v))}</span>`;
  } },
  { k: 'overhauled', t: '是否大修', g: 'value', w: 84, type: 'enum', cell: (a) => tagCell(a, { k: 'overhauled' }) },
  { k: 'overhaulDate', t: '大修时间', g: 'value', w: 104 },
  { k: 'overhaulAmount', t: '大修金额(元)', g: 'value', w: 118, type: 'number', money: true, right: true, sort: 'overhaulAmount' },

  // ---------- 使用与处置 ----------
  { k: 'idleLong', t: '长期闲置', g: 'usage', w: 84, type: 'enum', cell: (a) => tagCell(a, { k: 'idleLong' }) },
  { k: 'idleLongStart', t: '长期闲置起始', g: 'usage', w: 130 },
  { k: 'idleStage', t: '阶段性闲置', g: 'usage', w: 96, type: 'enum', cell: (a) => tagCell(a, { k: 'idleStage' }) },
  { k: 'idleStageStart', t: '阶段闲置起始', g: 'usage', w: 130 },
  { k: 'rentedOut', t: '出租出借', g: 'usage', w: 84, type: 'enum', cell: (a) => tagCell(a, { k: 'rentedOut' }) },
  { k: 'rentParty', t: '出租出借单位', g: 'usage', w: 150 },
  { k: 'rentTerm', t: '出租出借期限', g: 'usage', w: 170 },
  { k: 'rentIncome', t: '出租收益(元)', g: 'usage', w: 118, type: 'number', money: true, right: true, sort: 'rentIncome' },
  { k: 'leasedIn', t: '租入借入', g: 'usage', w: 84, type: 'enum', cell: (a) => tagCell(a, { k: 'leasedIn' }) },
  { k: 'leaseParty', t: '租入借入单位', g: 'usage', w: 150 },
  { k: 'leaseTerm', t: '租入借入期限', g: 'usage', w: 160 },
  { k: 'leaseRent', t: '租入租金(元)', g: 'usage', w: 118, type: 'number', money: true, right: true, sort: 'leaseRent' },
  { k: 'historicalIssue', t: '历史遗留问题', g: 'usage', w: 110, type: 'enum', cell: (a) => (String(a.historicalIssue || '') === '是'
    ? '<span class="tag r">是</span>'
    : (a.historicalIssue ? `<span class="tag n">${esc(a.historicalIssue)}</span>` : '<span class="muted">-</span>')) },
  { k: 'mixedUse', t: '混合使用', g: 'usage', w: 96, type: 'enum', cell: (a) => tagCell(a, { k: 'mixedUse' }) },
  { k: 'remark', t: '备注', g: 'usage', w: 200 },

  // ---------- 地图标注 ----------
  { k: 'marked', t: '地图标注', g: 'geo', w: 88, cell: (a) => (Number.isFinite(a.lng) && Number.isFinite(a.lat)
    ? '<span class="tag g">已标注</span>' : '<span class="tag n">未标注</span>') },
  { k: 'geoAddress', t: '标注地址', g: 'geo', w: 200 },
  { k: 'lng', t: '经度', g: 'geo', w: 104, type: 'number', mono: true, right: true, cell: (a) => (Number.isFinite(a.lng) ? `<span class="mono">${a.lng.toFixed(6)}</span>` : '<span class="muted">-</span>') },
  { k: 'lat', t: '纬度', g: 'geo', w: 104, type: 'number', mono: true, right: true, cell: (a) => (Number.isFinite(a.lat) ? `<span class="mono">${a.lat.toFixed(6)}</span>` : '<span class="muted">-</span>') },
  { k: 'geoBy', t: '标注人', g: 'geo', w: 96 },
  { k: 'geoAt', t: '标注时间', g: 'geo', w: 110, cell: (a) => `<span class="nowrap muted">${esc(fmt.date(a.geoAt))}</span>` },

  // ---------- 系统信息 ----------
  { k: 'createdBy', t: '创建人', g: 'sys', w: 100 },
  { k: 'createdAt', t: '创建时间', g: 'sys', w: 110, cell: (a) => `<span class="nowrap muted">${esc(fmt.date(a.createdAt))}</span>` },
  { k: 'updatedBy', t: '更新人', g: 'sys', w: 100 },
  { k: 'updatedAt', t: '更新时间', g: 'sys', w: 110, sort: 'updatedAt', cell: (a) => `<span class="nowrap muted">${esc(fmt.rel(a.updatedAt))}</span>` },
];

const COL_MAP = new Map(COL_DEFS.map((c) => [c.k, c]));

/* ------------------------------ 自定义筛选 ------------------------------ */

/** 可用于自定义筛选的字段：排除虚拟列与系统元数据（它们不是 assets 普通列或无筛选意义） */
const AF_FIELDS = COL_DEFS.filter((c) => c.g !== 'geo' && c.g !== 'sys' && c.k !== 'marked');

/** 运算符定义：value=false 表示不需要输入值 */
const AF_OPS = [
  { k: 'eq', t: '等于', needValue: true, types: ['text', 'number', 'date', 'enum'] },
  { k: 'ne', t: '不等于', needValue: true, types: ['text', 'number', 'date', 'enum'] },
  { k: 'contains', t: '包含', needValue: true, types: ['text'] },
  { k: 'notcontains', t: '不包含', needValue: true, types: ['text'] },
  { k: 'gt', t: '大于', needValue: true, types: ['number', 'date'] },
  { k: 'gte', t: '大于等于', needValue: true, types: ['number', 'date'] },
  { k: 'lt', t: '小于', needValue: true, types: ['number', 'date'] },
  { k: 'lte', t: '小于等于', needValue: true, types: ['number', 'date'] },
  { k: 'isempty', t: '为空', needValue: false, types: ['text', 'number', 'date', 'enum'] },
  { k: 'notempty', t: '不为空', needValue: false, types: ['text', 'number', 'date', 'enum'] },
];
const AF_OP_MAP = new Map(AF_OPS.map((o) => [o.k, o]));
/** 字段类型 -> 可用运算符 */
function afOpsFor(type) {
  const t = type || 'text';
  return AF_OPS.filter((o) => o.types.indexOf(t) >= 0);
}
/** 过滤出有效规则（字段/运算符合法、需要值的值非空），并序列化为后端参数 */
function advancedFilterParam() {
  const rules = (ListState.af || []).filter((r) => {
    if (!r || !COL_MAP.has(r.field)) return false;
    const op = AF_OP_MAP.get(r.op);
    if (!op) return false;
    if (op.needValue && (r.value === '' || r.value === null || r.value === undefined)) return false;
    return true;
  });
  return rules.length ? JSON.stringify({ rules }) : '';
}

/** 源表全部业务字段（不含地图/系统元数据） */
const SRC_KEYS = COL_DEFS.filter((c) => c.g !== 'geo' && c.g !== 'sys' || c.k === 'marked').map((c) => c.k);

/** 核心精简视图 */
const CORE_KEYS = ['rowNo', 'name', 'category', 'useStatus', 'useUnit', 'location', 'area', 'originalValue', 'marked', 'updatedAt'];

const ALL_KEYS = COL_DEFS.map((c) => c.k);

const LS_COLS = 'listCols';

function loadCols() {
  try {
    const v = JSON.parse(localStorage.getItem(LS_COLS) || 'null');
    if (Array.isArray(v) && v.length) return v.filter((k) => COL_MAP.has(k));
  } catch (e) { /* 忽略损坏的存储 */ }
  return SRC_KEYS.slice();
}

function saveCols(keys) {
  try { localStorage.setItem(LS_COLS, JSON.stringify(keys)); } catch (e) { /* 隐私模式下忽略 */ }
}

let VISIBLE_COLS = loadCols();

Pages.assets = {
  title: '资产台账',
  render(root) {
    VISIBLE_COLS = loadCols();
    const wrap = h('<div class="card"></div>');
    root.appendChild(wrap);
    // 筛选变化只刷新表格数据，不重建工具栏：多选面板可保持展开连续勾选
    const sels = buildToolbar(wrap, () => load());
    const bodyWrap = h('<div class="card-b tight"><div class="tbl-wrap lst"></div></div>');
    wrap.appendChild(bodyWrap);
    const pager = h('<div class="pager"></div>');
    wrap.appendChild(pager);
    load();

    // 当前生效的「单位」筛选：全局单位树选择(Scope.unit)与列表内单位筛选取交集
    function unitFilterInfo() {
      let unitFilter = ListState.unit;
      let empty = false;
      if (Scope.unit) {
        // 全局单位按「含下级」口径，列表内单位筛选只要落在该子树内即保留
        const scope = new Set(Scope.subtreeNames(Scope.unit));
        unitFilter = ListState.unit.length ? ListState.unit.filter((u) => scope.has(u)) : [Scope.unit];
        if (!unitFilter.length) empty = true;   // 交集为空：无匹配记录
      }
      return { unitFilter, empty };
    }

    // 列表加载与「表头全选」共用的筛选参数（保证两者筛选项完全一致）
    function filterParams() {
      const { unitFilter } = unitFilterInfo();
      return {
        q: ListState.q,
        category: ListState.category,
        useStatus: ListState.useStatus,
        hasTitle: ListState.hasTitle,
        historicalIssue: ListState.historicalIssue,
        mixedUse: ListState.mixedUse,
        unit: unitFilter,
        marked: ListState.marked,
        photo: ListState.photo,
        areaMin: ListState.areaMin,
        areaMax: ListState.areaMax,
        af: advancedFilterParam(),
        sort: ListState.sort,
        order: ListState.order,
      };
    }

    /** 下拉候选值：按台账实际数据实时刷新（资产增删改、单位切换后自动跟上） */
    let lastFilterOpts = '';
    async function refreshFilterOptions() {
      try {
        const { unitFilter } = unitFilterInfo();
        const r = await API.getQ('/api/assets/filter-options', { unit: unitFilter });
        const json = JSON.stringify(r || {});
        if (json === lastFilterOpts) return;   // 数据没变就不重建 DOM，避免输入焦点跳动
        lastFilterOpts = json;
        Object.keys(sels).forEach((key) => {
          const sel = sels[key];
          const list = r && r[key];
          if (!Array.isArray(list)) return;   // 标注等固定候选项不由接口返回
          // 已选值即使暂时无匹配数据也保留，避免筛选条件莫名被清掉
          sel.setOptions(list);
        });
      } catch (e) { /* 旧后端没有该接口时保留 Session.options 兜底，不报错 */ }
    }

    async function load() {
      refreshFilterOptions();
      const tblWrap = $('.tbl-wrap', bodyWrap);
      tblWrap.innerHTML = '<div class="empty">加载中…</div>';
      const { empty } = unitFilterInfo();
      if (empty) {           // 交集为空：不请求，直接显示空表
        ListState.total = 0;
        ListState.rows = [];
        renderTable(tblWrap);
        renderPager(pager);
        return;
      }
      try {
        const r = await API.getQ('/api/assets', Object.assign(filterParams(), {
          page: ListState.page,
          pageSize: ListState.pageSize,
        }));
        ListState.total = r.total;
        ListState.rows = r.rows;
        renderTable(tblWrap);
        renderPager(pager);
      } catch (e) {
        tblWrap.innerHTML = `<div class="empty"><div class="ic">⚠</div><div>${esc(e.message)}</div></div>`;
      }
    }

    function renderTable(box) {
      clear(box);
      if (!ListState.rows.length) {
        box.appendChild(h('<div class="empty"><div class="ic">▤</div><div>没有符合条件的资产记录</div></div>'));
        return;
      }
      const cols = VISIBLE_COLS.map((k) => COL_MAP.get(k)).filter(Boolean);
      const ACT_W = 168;              // 操作列宽（冻结在右侧）
      const totalW = cols.reduce((s, c) => s + c.w, 0) + 34 + ACT_W;

      // 固定布局 + 精确宽度：列宽不再被拉伸，冻结列的 left 偏移才能严格对齐
      const tbl = h(`<table class="tbl fixed" style="width:${totalW}px"><thead><tr></tr></thead><tbody></tbody></table>`);
      const tr = $('thead tr', tbl);

      const allOn = ListState.rows.length && ListState.rows.every((r) => ListState.selected.has(r.id));
      tr.appendChild(h(`<th class="fx" style="left:0;width:34px"><input type="checkbox" id="ck-all" ${allOn ? 'checked' : ''}></th>`));

      // 最后一个冻结列需要分隔阴影
      let lastFx = -1;
      cols.forEach((c, i) => { if (c.freeze) lastFx = i; });

      // 冻结列左侧偏移：34(选择框) + 前面各列宽度
      let left = 34;
      cols.forEach((c, i) => {
        const isSort = c.sort && c.sort === ListState.sort;
        const th = h(`<th class="${c.sort ? 'sortable' : ''} ${c.right ? 'right' : ''} ${c.freeze ? 'fx' : ''} ${i === lastFx ? 'fx-last' : ''}" style="width:${c.w}px${c.freeze ? `;left:${left}px` : ''}">${esc(c.t)}${c.sort ? `<span class="arw">${isSort ? (ListState.order === 'asc' ? ' ▲' : ' ▼') : ' ⇅'}</span>` : ''}</th>`);
        if (c.sort) {
          on(th, 'click', () => {
            if (ListState.sort === c.sort) ListState.order = ListState.order === 'asc' ? 'desc' : 'asc';
            else { ListState.sort = c.sort; ListState.order = 'desc'; }
            load();
          });
        }
        tr.appendChild(th);
        left += c.w;
      });
      tr.appendChild(h(`<th class="fxr" style="width:${ACT_W}px">操作</th>`));

      const tb = $('tbody', tbl);
      ListState.rows.forEach((a, i) => {
        const tds = cols.map((c, i) => {
          const cls = [c.right ? 'right' : '', c.freeze ? 'fx' : '', c.mono ? 'mono' : '', i === lastFx ? 'fx-last' : ''].filter(Boolean).join(' ');
          const inner = c.cell ? c.cell(a) : defCell(a, c);
          return `<td class="${cls}" style="width:${c.w}px${c.freeze ? `;left:${leftOffset(cols, c)}px` : ''}">${inner}</td>`;
        }).join('');
        const pending = a.approvalStatus === 'pending';
        const row = h(`<tr class="${ListState.selected.has(a.id) ? 'sel' : ''} ${pending ? 'ap-pending' : ''}" title="${pending ? '该资产有变更申请待审批，已置顶显示' : ''}">
          <td class="fx" style="left:0"><input type="checkbox" class="ck" data-id="${a.id}" ${ListState.selected.has(a.id) ? 'checked' : ''}></td>
          ${tds}
          <td class="act fxr" style="width:${ACT_W}px">
            ${pending ? '<span class="ap-flag">待审批</span>' : ''}
            ${Session.canWriteAsset(a)
              ? `<span class="link" data-act="edit" data-id="${a.id}">编辑</span>`
              : `<span class="link" data-act="view" data-id="${a.id}">查看</span>`}
            <span class="link" data-act="map" data-id="${a.id}">定位</span>
            ${Session.can('delete') && Session.canWriteAsset(a) ? `<span class="link dg" data-act="del" data-id="${a.id}">删除</span>` : ''}
          </td>
        </tr>`);
        tb.appendChild(row);
      });
      box.appendChild(tbl);

      on($('#ck-all', box), 'change', async (e) => {
        const on2 = e.target.checked;
        // 选择「当前筛选条件下全部记录」（跨分页），而非仅当前页
        try {
          const r = await API.getQ('/api/assets/ids', filterParams());
          (r.ids || []).forEach((id) => { if (on2) ListState.selected.add(id); else ListState.selected.delete(id); });
        } catch (err) {
          toast(err.message, 'err');
        }
        renderTable(box);
        renderPager(pager);
      });
      $$('.ck', box).forEach((ck) => on(ck, 'change', (e) => {
        const id = ck.dataset.id;
        if (e.target.checked) ListState.selected.add(id); else ListState.selected.delete(id);
        renderPager(pager);
      }));
      $$('[data-act]', box).forEach((n) => on(n, 'click', () => {
        const id = n.dataset.id;
        const a = ListState.rows.find((x) => x.id === id);
        const act = n.dataset.act;
        if (act === 'view') AssetForm.view(a);
        else if (act === 'edit') AssetForm.edit(a, () => load());
        else if (act === 'map') { location.hash = '#/map'; setTimeout(() => MapPage.focus(id), 260); }
        else if (act === 'del') delOne(a, () => load());
      }));
    }

    function renderPager(box) {
      clear(box);
      const total = ListState.total;
      const pages = Math.max(1, Math.ceil(total / ListState.pageSize));
      const sel = ListState.selected.size;
      const from = total ? (ListState.page - 1) * ListState.pageSize + 1 : 0;
      const to = Math.min(total, ListState.page * ListState.pageSize);

      box.appendChild(h(`<div class="info">共 ${fmt.n(total)} 条，当前 ${from}-${to} 条${sel ? `，已选 ${sel} 条` : ''}</div>`));
      box.appendChild(h('<div class="spacer"></div>'));

      if (Session.can('export')) {
        const ex = h('<button class="btn sm">导出当前结果</button>');
        on(ex, 'click', () => downloadExport());
        box.appendChild(ex);
      }
      // 统计全部跨页选中记录。原来只数当前页 rows（默认每页 20 条），
      // 导致「批量删除」数字最多显示 20；无写权限的由后端跳过并返回 denied。
      const selCount = ListState.selected.size;
      if (selCount && Session.can('delete')) {
        const bd = h(`<button class="btn sm danger">批量删除 (${selCount})</button>`);
        on(bd, 'click', async () => {
          if (!await confirmDlg(`确定删除选中的 <b>${selCount}</b> 条资产记录吗？无权限的记录会自动跳过。此操作不可恢复。`)) return;
          // 下级单位批量删除同样走审批：逐条生成申请单，共用一次要件上传
          if (!Session.isSysAdmin()) {
            try {
              const all = await API.getQ('/api/assets', Object.assign(filterParams(), { page: 1, pageSize: 'all' }));
              const picked = (all.rows || []).filter((a) => ListState.selected.has(a.id));
              Approval.submitBatchDelete(picked, () => { ListState.selected.clear(); load(); });
            } catch (e) { toast(e.message, 'err'); }
            return;
          }
          try {
            const r = await API.post('/api/assets/batch-delete', { ids: [...ListState.selected] });
            toast(`已删除 ${r.removed} 条${r.denied ? `，${r.denied} 条无权限` : ''}`, 'ok');
            ListState.selected.clear();
            load();
          } catch (e) { toast(e.message, 'err'); }
        });
        box.appendChild(bd);
      }

      const pb = h('<div style="display:flex;gap:6px;align-items:center"></div>');
      const mk = (t, p, dis) => {
        const b = h(`<button class="btn sm" ${dis ? 'disabled' : ''}>${t}</button>`);
        if (!dis) on(b, 'click', () => { ListState.page = p; load(); });
        pb.appendChild(b);
      };
      mk('首页', 1, ListState.page <= 1);
      mk('上一页', ListState.page - 1, ListState.page <= 1);
      pb.appendChild(h(`<span class="muted" style="padding:0 6px">${ListState.page} / ${pages}</span>`));
      mk('下一页', ListState.page + 1, ListState.page >= pages);
      mk('末页', pages, ListState.page >= pages);
      const sz = h('<select class="sel" style="width:88px"></select>');
      [20, 50, 100, 200].forEach((n) => sz.appendChild(h(`<option value="${n}" ${n === ListState.pageSize ? 'selected' : ''}>${n} 条/页</option>`)));
      on(sz, 'change', () => { ListState.pageSize = Number(sz.value); ListState.page = 1; load(); });
      pb.appendChild(sz);
      box.appendChild(pb);
    }

    async function downloadExport() {
      const p = new URLSearchParams();
      if (ListState.q) p.set('q', ListState.q);
      if (ListState.category.length) p.set('category', ListState.category.join(','));
      if (ListState.useStatus.length) p.set('useStatus', ListState.useStatus.join(','));
      if (ListState.hasTitle.length) p.set('hasTitle', ListState.hasTitle.join(','));
      if (ListState.historicalIssue.length) p.set('historicalIssue', ListState.historicalIssue.join(','));
      if (ListState.mixedUse.length) p.set('mixedUse', ListState.mixedUse.join(','));
      // 与列表筛选取交集；交集为空则无可导出记录
      let unitParam = ListState.unit;
      if (Scope.unit) {
        unitParam = ListState.unit.length ? ListState.unit.filter((u) => u === Scope.unit) : [Scope.unit];
        if (!unitParam.length) { toast('当前筛选条件下没有可导出的记录', 'warn'); return; }
      }
      if (unitParam.length) p.set('unit', unitParam.join(','));
      if (ListState.marked.length) p.set('marked', ListState.marked.join(','));
      if (ListState.photo.length) p.set('photo', ListState.photo.join(','));
      if (ListState.selected.size) p.set('ids', [...ListState.selected].join(','));
      else {
        if (ListState.areaMin) p.set('areaMin', ListState.areaMin);
        if (ListState.areaMax) p.set('areaMax', ListState.areaMax);
        p.set('sort', ListState.sort);
        p.set('order', ListState.order);
        p.set('pageSize', 'all');
      }
      try {
        // 全选时 ID 列表可能上千个，拼进 URL 会被判 431，改走 POST + JSON body
        const body = { format: 'xlsx' };
        p.forEach((v, k) => { body[k] = v; });
        await downloadAuthPost('/api/export', body, `房产土地台账-${new Date().toISOString().slice(0, 10)}.xlsx`);
        toast('已导出 Excel', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    }
  },
};

/** 冻结列的左偏移：34(选择框) + 之前所有列宽度之和 */
function leftOffset(cols, target) {
  let x = 34;
  for (const c of cols) {
    if (c === target) return x;
    x += c.w;
  }
  return x;
}

/* ------------------------------ 工具栏 ------------------------------ */

function buildToolbar(wrap, refresh) {
  const tb = h('<div class="toolbar"></div>');
  wrap.appendChild(tb);

  const search = h(`<div class="search"><span class="si">⌕</span><input class="inp" placeholder="搜索名称/编号/坐落/证号/单位"></div>`);
  const si = $('.inp', search);
  si.value = ListState.q;
  let timer;
  on(si, 'input', () => {
    clearTimeout(timer);
    timer = setTimeout(() => { ListState.q = si.value.trim(); ListState.page = 1; reloadList(wrap); }, 260);
  });
  tb.appendChild(search);

  const sels = {};
  // 筛选下拉统一支持「同一字段复选」：空选 = 全部，勾选多项按 IN 查询
  const mkSel = (label, key, opts) => {
    const box = h(`<div style="display:flex;align-items:center;gap:5px"><span class="muted" style="font-size:12px">${label}</span></div>`);
    const sel = multiSelect({
      options: opts || [],
      selected: ListState[key] || [],
      width: 118,
      onChange: (vals) => { ListState[key] = vals; ListState.page = 1; refresh(); },
    });
    box.appendChild(sel.el);
    tb.appendChild(box);
    sels[key] = sel;
    return sel;
  };

  const opts = Session.options || {};
  const F = (k) => (opts.fields || []).find((x) => x.key === k);
  const seed = (k) => (F(k) || {}).options || [];
  mkSel('分类', 'category', seed('category'));
  mkSel('状态', 'useStatus', seed('useStatus'));
  mkSel('产权', 'hasTitle', seed('hasTitle'));
  mkSel('遗留问题', 'historicalIssue', seed('historicalIssue'));
  mkSel('混合使用', 'mixedUse', seed('mixedUse'));
  // 已通过左侧单位树限定单位时，工具栏不再重复提供单位筛选
  if (!Scope.unit) mkSel('单位', 'unit', opts.units || []);
  else ListState.unit = [];

  const mk = multiSelect({
    options: ['yes', 'no'],
    selected: ListState.marked || [],
    labelMap: { yes: '已标注', no: '未标注' },
    width: 88,
    onChange: (vals) => { ListState.marked = vals; ListState.page = 1; refresh(); },
  });
  const mkBox = h('<div style="display:flex;align-items:center;gap:5px"><span class="muted" style="font-size:12px">标注</span></div>');
  mkBox.appendChild(mk.el);
  tb.appendChild(mkBox);
  sels.marked = mk;

  // 落图：按 images 表是否已有上传图片筛选，与「标注」并列
  const ph = multiSelect({
    options: ['yes', 'no'],
    selected: ListState.photo || [],
    labelMap: { yes: '已落图', no: '未落图' },
    width: 88,
    onChange: (vals) => { ListState.photo = vals; ListState.page = 1; refresh(); },
  });
  const phBox = h('<div style="display:flex;align-items:center;gap:5px"><span class="muted" style="font-size:12px">落图</span></div>');
  phBox.appendChild(ph.el);
  tb.appendChild(phBox);
  sels.photo = ph;

  tb.appendChild(h('<div class="spacer"></div>'));

  // 自定义筛选
  const afBtn = h('<button class="btn">⚑ 自定义筛选</button>');
  function updateAfBtn() {
    const n = (ListState.af || []).filter((r) => r && COL_MAP.has(r.field) && AF_OP_MAP.has(r.op)
      && (!AF_OP_MAP.get(r.op).needValue || (r.value !== '' && r.value != null))).length;
    afBtn.textContent = n ? '⚑ 自定义筛选 (' + n + ')' : '⚑ 自定义筛选';
    afBtn.classList.toggle('pri', n > 0);
  }
  updateAfBtn();
  on(afBtn, 'click', () => openAdvancedFilter(refresh, updateAfBtn));
  tb.appendChild(afBtn);

  // 数据质量检测：按 14 条规则扫描当前可见范围
  const qcBtn = h('<button class="btn">✓ 数据质量检测</button>');
  on(qcBtn, 'click', () => openQualityCheck(refresh));
  tb.appendChild(qcBtn);

  // 列设置
  const colBtn = h(`<button class="btn">列设置 ${VISIBLE_COLS.length}/${ALL_KEYS.length}</button>`);
  on(colBtn, 'click', () => openColPicker(wrap));
  tb.appendChild(colBtn);

  if (Session.can('write')) {
    const add = h('<button class="btn pri">＋ 新增资产</button>');
    on(add, 'click', () => AssetForm.create(() => reloadList(wrap)));
    tb.appendChild(add);
  }
  const rst = h('<button class="btn">重置筛选</button>');
  on(rst, 'click', () => {
    Object.assign(ListState, { q: '', category: [], useStatus: [], hasTitle: [], historicalIssue: [], mixedUse: [], unit: [], marked: [], photo: [], areaMin: '', areaMax: '', af: [], page: 1, sort: 'rowNo', order: 'asc' });
    ListState.selected.clear();
    // 用 reloadList：先清空内容容器再渲染，避免叠加出第二个台账版块
    reloadList(wrap);
  });
  tb.appendChild(rst);

  // 配色图例：与台账圆点、地图点位同一套「房产性质」配色，便于台账与地图对照
  const lg = h('<div class="lst-legend" style="padding:5px 12px 7px;border-bottom:1px solid var(--line-2)"></div>');
  lg.innerHTML = '<span class="muted">房产性质配色：</span>'
    + PROP_KINDS.map((k) => `<span class="li"><span class="dot" style="background:${PROP_COLOR[k]}"></span>${esc(PROP_LABEL[k])}</span>`).join('');
  wrap.appendChild(lg);
  return sels;
}

/* ------------------------------ 自定义筛选弹窗 ------------------------------ */

/**
 * 自定义筛选：多条规则 + AND/OR 关系符组合。
 * 每条规则：join（与上一条的关系，首条固定"且"）、field、op、value。
 * 变更先存在 draft，点「应用」才写回 ListState 并刷新表格。
 */
function openAdvancedFilter(refresh, afterApply) {
  // 深拷贝现有规则作为草稿；空则给一条默认规则
  const draft = (ListState.af || []).map((r) => Object.assign({}, r));
  if (!draft.length) draft.push({ join: 'AND', field: 'name', op: 'contains', value: '' });

  const root = h('<div class="af-wrap"></div>');
  const tip = h('<div class="af-tip">按字段设置条件，多条之间可选择「且 / 或」关系组合。留空的值不会参与筛选。</div>');
  root.appendChild(tip);
  const listBox = h('<div class="af-list"></div>');
  root.appendChild(listBox);
  const addBtn = h('<button class="btn sm">＋ 添加条件</button>');
  const bar = h('<div class="af-bar"></div>');
  bar.appendChild(addBtn);
  const clearBtn = h('<button class="btn sm">清空全部</button>');
  bar.appendChild(clearBtn);
  root.appendChild(bar);

  /** 按字段类型重建运算符下拉；切换字段时把 op 重置为该类型第一个可用运算符 */
  function opsFor(field) {
    const f = COL_MAP.get(field);
    return afOpsFor(f && f.type);
  }

  function makeRow(rule, idx) {
    const row = h('<div class="af-row"></div>');

    // 关系符（首条固定显示"起始条件"，其余可切 AND/OR）
    let joinSel = null;
    if (idx === 0) {
      row.appendChild(h('<span class="af-join-first">起始条件</span>'));
    } else {
      joinSel = h('<select class="sel af-join"></select>');
      [['AND', '且 (AND)'], ['OR', '或 (OR)']].forEach(([v, t]) => {
        const op = h(`<option value="${v}">${t}</option>`);
        if (String(rule.join || 'AND').toUpperCase() === v) op.selected = true;
        joinSel.appendChild(op);
      });
      on(joinSel, 'change', () => { rule.join = joinSel.value; });
      row.appendChild(joinSel);
    }

    // 字段
    const fieldSel = h('<select class="sel af-field"></select>');
    AF_FIELDS.forEach((c) => {
      const op = h(`<option value="${c.k}">${esc(c.t)}</option>`);
      if (rule.field === c.k) op.selected = true;
      fieldSel.appendChild(op);
    });
    row.appendChild(fieldSel);

    // 运算符（随字段类型变化）
    const opSel = h('<select class="sel af-op"></select>');
    function fillOps() {
      opSel.innerHTML = '';
      const avail = opsFor(rule.field);
      avail.forEach((o) => {
        const el = h(`<option value="${o.k}">${esc(o.t)}</option>`);
        if (rule.op === o.k) el.selected = true;
        opSel.appendChild(el);
      });
      if (!avail.some((o) => o.k === rule.op)) rule.op = avail.length ? avail[0].k : 'eq';
      opSel.value = rule.op;
    }
    fillOps();
    row.appendChild(opSel);

    // 值输入（isempty/notempty 不需要值）
    const valWrap = h('<span class="af-val"></span>');
    function fillValue() {
      valWrap.innerHTML = '';
      const op = AF_OP_MAP.get(rule.op);
      if (!op || !op.needValue) { valWrap.appendChild(h('<span class="muted af-noval">无需填写</span>')); return; }
      const f = COL_MAP.get(rule.field);
      let input;
      if (f && f.type === 'enum' && Session.options && (Session.options.fields || []).length) {
        const sf = (Session.options.fields || []).find((x) => x.key === rule.field);
        if (sf && sf.options && sf.options.length) {
          input = h('<select class="sel"></select>');
          const blank = h('<option value="">请选择…</option>');
          input.appendChild(blank);
          sf.options.forEach((v) => {
            const el = h(`<option value="${esc(v)}">${esc(v)}</option>`);
            if (String(rule.value) === String(v)) el.selected = true;
            input.appendChild(el);
          });
        }
      }
      if (!input) {
        input = h(`<input class="inp" placeholder="输入值">`);
        input.value = rule.value == null ? '' : String(rule.value);
      }
      on(input, 'input', () => { rule.value = input.value; });
      on(input, 'change', () => { rule.value = input.value; });
      valWrap.appendChild(input);
    }
    fillValue();
    row.appendChild(valWrap);

    // 删除
    const del = h('<button class="btn sm af-del" title="删除此条件">✕</button>');
    on(del, 'click', () => {
      const i = draft.indexOf(rule);
      if (i >= 0) draft.splice(i, 1);
      rebuild();
    });
    row.appendChild(del);

    // 事件：切字段 → 重置运算符与值；切运算符 → 重建值输入
    on(fieldSel, 'change', () => {
      rule.field = fieldSel.value;
      rule.value = '';
      fillOps();
      fillValue();
    });
    on(opSel, 'change', () => { rule.op = opSel.value; fillValue(); });

    return row;
  }

  function rebuild() {
    listBox.innerHTML = '';
    draft.forEach((r, i) => listBox.appendChild(makeRow(r, i)));
  }
  rebuild();

  on(addBtn, 'click', () => {
    if (draft.length >= 30) { toast('最多添加 30 条条件', 'warn'); return; }
    const last = draft[draft.length - 1];
    const f = last ? COL_MAP.get(last.field) : null;
    const defOps = afOpsFor(f && f.type);
    draft.push({ join: 'AND', field: 'name', op: defOps.length ? defOps[0].k : 'contains', value: '' });
    rebuild();
  });
  on(clearBtn, 'click', () => { draft.length = 0; draft.push({ join: 'AND', field: 'name', op: 'contains', value: '' }); rebuild(); });

  modal({
    title: '自定义筛选',
    size: 'wide',
    bodyNode: root,
    buttons: [
      { text: '取消' },
      {
        text: '清除筛选',
        onClick: (c) => { ListState.af = []; ListState.page = 1; refresh(); if (afterApply) afterApply(); c(); },
      },
      {
        text: '应用筛选',
        cls: 'pri',
        onClick: (c) => {
          // 只保留有效规则
          const valid = draft.filter((r) => {
            const op = AF_OP_MAP.get(r.op);
            return r && COL_MAP.has(r.field) && op && (!op.needValue || (r.value !== '' && r.value != null));
          });
          ListState.af = valid;
          ListState.page = 1;
          refresh();
          if (afterApply) afterApply();
          c();
        },
      },
    ],
  });
}

/* ------------------------------ 数据质量检测 ------------------------------ */
/**
 * 按《判断规则.docx》的 12 条规则 + 期限过期规则 + 产权面积非空规则扫描当前可见范围（左侧单位树选中单位时含其下级），
 * 结果按规则分组展示；双击问题资产进入编辑界面，保存后自动回到本弹窗并即时重跑检测。
 */
async function openQualityCheck(refresh) {
  const root = h('<div class="qc"></div>');
  const summary = h('<div class="set-note" style="margin-bottom:10px">正在检测当前范围内的数据，请稍候…</div>');
  root.appendChild(summary);
  const listBox = h('<div></div>');
  root.appendChild(listBox);
  const unit = (Scope && Scope.unit) ? Scope.unit : '';

  const dlg = modal({
    title: '数据质量检测',
    size: 'wide',
    bodyNode: root,
    buttons: [{ text: '关闭' }],
  });

  let r;
  try {
    r = await API.get('/api/quality/check' + (unit ? '?unit=' + encodeURIComponent(unit) : ''));
  } catch (e) {
    summary.className = 'set-note warn';
    summary.textContent = '检测失败：' + (e && e.message ? e.message : String(e));
    return;
  }
  if (!r || typeof r.checked !== 'number') {
    summary.className = 'set-note warn';
    summary.textContent = '检测失败：服务端未返回有效结果';
    return;
  }
  summary.className = 'set-note';
  summary.innerHTML = `检测范围：<b>${esc(r.scopeLabel || '全部可见单位')}</b>　共 <b>${r.checked}</b> 条资产，`
    + `发现 <b style="color:var(--danger)">${r.problems}</b> 处问题，涉及 <b>${r.affected}</b> 条资产。`
    + `<br><span class="muted">检测时间：${esc(String(r.checkedAt || '').slice(0, 19).replace('T', ' '))}；仅检测、不修改任何数据。双击下方问题资产可进入编辑，保存后自动重新检测。</span>`;

  const rules = r.rules || [];
  if (!rules.length) {
    listBox.innerHTML = '<div class="set-note" style="color:var(--ok);margin-top:8px">✓ 未发现问题，当前范围内数据符合全部 14 条规则。</div>';
    return;
  }
  for (const rule of rules) {
    const card = h(`<div class="card" style="margin-top:10px">
      <div class="card-h"><h4 style="margin:0;font-size:13px">${esc(rule.title)} <span class="muted">（${rule.count} 处）</span></h4></div>
      <div class="card-b" style="padding:8px 12px"></div>
    </div>`);
    const body = $('.card-b', card);
    for (const s of (rule.samples || [])) {
      const row = h('<div class="qc-row" data-id="' + esc(s.id || '') + '" title="双击编辑此资产" style="padding:5px 0;border-bottom:1px solid var(--line-2);font-size:12.5px;line-height:1.6;cursor:pointer"></div>');
      const loc = [s.unit, s.name, s.assetNo ? '编号 ' + s.assetNo : ''].filter(Boolean).join(' · ');
      row.innerHTML = `<div><b>${esc(loc)}</b></div><div class="muted">${esc(s.hint)}</div>`;
      body.appendChild(row);
    }
    if (rule.count > (rule.samples || []).length) {
      body.appendChild(h(`<div class="muted" style="padding-top:6px;font-size:11.5px">……另有 ${rule.count - (rule.samples || []).length} 处同类问题未列出</div>`));
    }
    listBox.appendChild(card);
  }

  // 双击问题资产：关闭检测弹窗 → 打开资产编辑（只读资产走详情）→ 保存后刷新台账并即时重跑检测
  on(listBox, 'dblclick', async (e) => {
    const row = e.target.closest ? e.target.closest('.qc-row') : null;
    if (!row) return;
    const id = row.getAttribute('data-id');
    if (!id) return;
    let a;
    try {
      const d = await API.get('/api/assets/' + encodeURIComponent(id));
      a = d && d.asset;
    } catch (err) {
      toast('读取资产详情失败：' + (err && err.message ? err.message : String(err)), 'err');
      return;
    }
    if (!a) { toast('未找到该资产', 'err'); return; }
    // 关闭检测弹窗，避免与编辑/详情弹窗叠加；编辑弹窗关闭后（保存或取消）回到检测弹窗重新检测
    const back = () => { if (typeof refresh === 'function') refresh(); setTimeout(() => openQualityCheck(refresh), 120); };
    dlg.close();
    if (Session.canWriteAsset(a)) AssetForm.edit(a, null, back);
    else AssetForm.view(a, back);
  });
}

/* ------------------------------ 列设置弹窗 ------------------------------ */

function openColPicker(wrap) {
  const draft = new Set(VISIBLE_COLS);
  const root = h('<div class="colpick"></div>');

  const bar = h(`<div class="bar">
    <input class="inp" id="cp-q" placeholder="搜索字段名" style="width:180px">
    <div class="spacer" style="flex:1"></div>
    <button class="btn sm" data-p="core">核心视图</button>
    <button class="btn sm" data-p="src">源表全字段</button>
    <button class="btn sm" data-p="all">全部字段</button>
    <button class="btn sm" data-p="none">清空</button>
    <span class="muted" id="cp-n" style="font-size:12px"></span>
  </div>`);
  root.appendChild(bar);

  const grid = h('<div class="grp-wrap"></div>');
  root.appendChild(grid);

  const boxes = [];
  COL_GROUPS.forEach((g) => {
    const items = COL_DEFS.filter((c) => c.g === g.k);
    if (!items.length) return;
    const sec = h(`<div class="grp" data-g="${g.k}">
      <div class="grp-h"><span>${esc(g.t)}</span><span class="muted" style="font-weight:400">${items.length} 项</span>
        <span class="link" data-all="${g.k}" style="font-weight:400;margin-left:4px">全选</span>
        <span class="link" data-none="${g.k}" style="font-weight:400">清空</span>
      </div>
      <div class="ci-wrap"></div>
    </div>`);
    const cw = $('.ci-wrap', sec);
    items.forEach((c) => {
      const lb = h(`<label class="ci" title="${esc(c.t)}"><input type="checkbox" data-k="${c.k}" ${draft.has(c.k) ? 'checked' : ''}><span>${esc(c.t)}</span></label>`);
      const ck = $('input', lb);
      on(ck, 'change', () => { if (ck.checked) draft.add(c.k); else draft.delete(c.k); updateN(); });
      boxes.push({ el: lb, ck, c });
      cw.appendChild(lb);
    });
    grid.appendChild(sec);
  });

  const nEl = $('#cp-n', bar);
  function updateN() { nEl.textContent = `已选 ${draft.size} 列`; }
  updateN();

  on($('#cp-q', bar), 'input', (e) => {
    const kw = String(e.target.value || '').trim().toLowerCase();
    boxes.forEach(({ el, c }) => {
      el.style.display = (!kw || c.t.toLowerCase().includes(kw) || c.k.toLowerCase().includes(kw)) ? '' : 'none';
    });
    $$('.grp', grid).forEach((g) => {
      const vis = $$('.ci', g).some((x) => x.style.display !== 'none');
      g.style.display = vis ? '' : 'none';
    });
  });

  $$('[data-p]', bar).forEach((b) => on(b, 'click', () => {
    const p = b.dataset.p;
    let keys = [];
    if (p === 'core') keys = CORE_KEYS.slice();
    else if (p === 'src') keys = SRC_KEYS.slice();
    else if (p === 'all') keys = ALL_KEYS.slice();
    draft.clear();
    keys.forEach((k) => draft.add(k));
    boxes.forEach(({ ck, c }) => { ck.checked = draft.has(c.k); });
    updateN();
  }));

  $$('[data-all]', grid).forEach((b) => on(b, 'click', () => {
    COL_DEFS.filter((c) => c.g === b.dataset.all).forEach((c) => { draft.add(c.k); });
    boxes.forEach(({ ck, c }) => { ck.checked = draft.has(c.k); });
    updateN();
  }));
  $$('[data-none]', grid).forEach((b) => on(b, 'click', () => {
    const gk = b.dataset.none;
    const keep = ['name'];
    COL_DEFS.filter((c) => c.g === gk && keep.indexOf(c.k) < 0).forEach((c) => draft.delete(c.k));
    boxes.forEach(({ ck, c }) => { ck.checked = draft.has(c.k); });
    updateN();
  }));

  modal({
    title: '列设置',
    size: 'wide',
    bodyNode: root,
    buttons: [
      { text: '取消' },
      {
        text: '应用',
        cls: 'pri',
        onClick: (c) => {
          const keys = ALL_KEYS.filter((k) => draft.has(k));
          if (!keys.length) { toast('至少保留一列', 'err'); return; }
          saveCols(keys);
          VISIBLE_COLS = keys;
          reloadList(wrap);
          c();
        },
      },
    ],
  });
}

function reloadList(wrap) {
  const content = wrap.closest('.content');
  if (content) { clear(content); Pages.assets.render(content); }
}

async function delOne(a, done) {
  if (!await confirmDlg(`确定删除资产 <b>${esc(a.name || a.id)}</b> 吗？此操作不可恢复。`)) return;
  // 下级单位：删除进入审批流程，上传要件后等待上级单位审批，资产暂不删除
  if (!Session.isSysAdmin()) { Approval.submitDelete(a, done); return; }
  try {
    await API.del('/api/assets/' + a.id);
    toast('已删除', 'ok');
    done && done();
  } catch (e) { toast(e.message, 'err'); }
}
