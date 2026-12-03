'use strict';
/**
 * reportcfg —— 分析报告参数（**按单位维护，系统管理员可代各单位录入**）。
 *
 * 报告里有一小撮数字在资产台账里根本不存在（编制人数、内设科室数、税务所数等），
 * 只能由各单位按人事/财务口径自行维护。规则：
 *
 *   1. 每个单位维护「自己的」参数（settings 键 `reportUnits`，按单位 id 存）；
 *   2. 系统设置里的报告参数是**汇总**：各单位数值相加（截止日期取最晚）；
 *      系统管理员可直接在汇总表里代各单位录入 / 修改，也可删除「未登记单位」的残留条目；
 *      单位管理员仍只能维护本单位；
 *   3. 报告取数 = 统计范围内各单位参数之和，全部为空时由报告引擎兜底推算
 *      （见 lib/report.js）。
 *
 * 存储键：优先用单位 id（改名不丢配置）；台账中出现但未在单位表登记的单位用 `v:单位名`。
 * 注：早期的「全局默认」参数（settings 键 `report`）已停用，只保留读取以免误删历史数据。
 */
const repo = require('./repo.js');
const org = require('./org.js');

const GLOBAL_KEY = 'report';
const UNITS_KEY = 'reportUnits';
const VIRTUAL_PREFIX = 'v:';

/** 参数定义：key / 名称 / 单位 / 说明 / 兜底规则文字（设置页与规则说明共用） */
const PARAMS = [
  {
    key: 'approvedStaff',
    label: '编制干部职工人数',
    unit: '人',
    short: '编制人数',
    hint: '人事口径的编制数，用于「人均占用办公用房」的分母。',
    fallback: '各单位都未填写时取台账中「编制人数」的最大值；台账也没有则用「现有干部职工人数」代替。',
  },
  {
    key: 'actualStaff',
    label: '现有干部职工人数',
    unit: '人',
    short: '现有干部职工',
    hint: '在岗实有人数。台账每条记录填的是该房产内人数，同址会重复，不能直接求和。',
    fallback: '各单位都未填写时取台账「实际人数」的**不同取值**去重后求和——同一办公区多处房产会重复填写同一个人数，直接求和会成倍虚高。',
  },
  {
    key: 'deptCount',
    label: '内设科室（组、中心）数',
    unit: '个',
    short: '科室数',
    hint: '内设机构数量，台账无此字段，需手工维护。',
    fallback: '各单位都未填写时按标点切分资产「使用单位（使用人）」，取以「科/组/中心/办公室/部/党委/纪检组」结尾且不含「税务所」的名称去重计数。',
  },
  {
    key: 'officeCount',
    label: '税务所数',
    unit: '个',
    short: '税务所数',
    hint: '下属税务所数量，台账无此字段，需手工维护。',
    fallback: '各单位都未填写时取资产「使用单位（使用人）」中「××税务所」名称的去重数。',
  },
  {
    key: 'asOf',
    label: '报告截止日期',
    unit: '',
    short: '截止日期',
    hint: '报告口径的截止时间，会写进第二、三、四部分（「截止××××」）。',
    fallback: '各单位都未填写时取系统当天日期。',
  },
];

const PARAM_MAP = new Map(PARAMS.map((p) => [p.key, p]));

const DEFAULT_REPORT = () => ({
  approvedStaff: '',
  actualStaff: '',
  deptCount: '',
  officeCount: '',
  asOf: '',
});

/** 单个参数值归一化（set/setUnit 共用） */
function normOne(p, raw) {
  if (p.key === 'asOf') return raw == null ? '' : String(raw).trim().slice(0, 20);
  if (raw === '' || raw === null || raw === undefined) return '';
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.round(n) : '';
}

/** 把一段存储值补成完整的 5 个参数（缺项为空串，表示「未设置」） */
function normalize(raw) {
  const out = DEFAULT_REPORT();
  const src = raw && typeof raw === 'object' ? raw : {};
  PARAMS.forEach((p) => {
    const v = src[p.key];
    if (v === undefined || v === null) return;
    out[p.key] = normOne(p, v);
  });
  return out;
}

/** 在 cur 上应用 patch（只动 patch 里出现的键） */
function applyPatch(cur, patch) {
  const next = Object.assign({}, cur);
  PARAMS.forEach((p) => {
    if (!patch || !(p.key in patch)) return;
    next[p.key] = normOne(p, patch[p.key]);
  });
  return next;
}

/* ------------------------------ 历史「全局默认」（已停用） ------------------------------ */

/** 仅供读取历史数据；新逻辑中全局默认不再参与报告取数 */
async function get() {
  const cur = (await repo.settings.get(GLOBAL_KEY)) || {};
  return normalize(cur);
}

/* ------------------------------ 按单位 ------------------------------ */

async function readUnitMap() {
  const m = await repo.settings.get(UNITS_KEY, {});
  return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {};
}

async function writeUnitMap(m) {
  await repo.settings.set(UNITS_KEY, m);
}

/** 单位名 → 存储 key（优先单位 id；未登记单位用 v:名称；本身已是 key 则原样返回） */
async function keyOfName(name) {
  const n = String(name || '').trim();
  if (!n) return '';
  if (n.indexOf(VIRTUAL_PREFIX) === 0 || /^unit_/.test(n)) return n;
  const u = await repo.units.byName(n);
  return u && u.id ? u.id : VIRTUAL_PREFIX + n;
}

/** 存储 key → 单位显示名（找不到时返回空串） */
async function nameOfKey(key) {
  const k = String(key || '').trim();
  if (!k) return '';
  if (k.indexOf(VIRTUAL_PREFIX) === 0) return k.slice(VIRTUAL_PREFIX.length);
  const u = await repo.units.byId(k);
  return u ? u.name : '';
}

/** 某单位已设置的参数（未设置项为空串） */
async function getUnit(key) {
  if (!key) return DEFAULT_REPORT();
  const m = await readUnitMap();
  return normalize(m[key]);
}

/** 是否为「顶级汇总单位」（有下级的最上层，参数自动汇总、不可修改） */
async function isAutoUnit(key) {
  if (!key) return false;
  const unit = await repo.units.byId(String(key));
  return !!unit && org.levelOf(unit) === 0 && org.childrenOf(unit.id).length > 0;
}

/** 写入某单位参数 */
async function setUnit(key, patch) {
  if (!key) throw new Error('缺少单位');
  const m = await readUnitMap();
  const next = applyPatch(normalize(m[key]), patch);
  m[key] = next;
  await writeUnitMap(m);
  return next;
}

/** 清除某单位的单独设置 */
async function resetUnit(key) {
  if (!key) throw new Error('缺少单位');
  const m = await readUnitMap();
  delete m[key];
  await writeUnitMap(m);
  return DEFAULT_REPORT();
}

/**
 * 系统管理员在汇总页批量代录：一次写入多个单位的参数，并可删除残留的未登记条目。
 * values 覆盖该单位提交的参数（前端提交完整 5 项）；全部留空则移除该条目，
 * 避免汇总页再次冒出空壳「未登记单位」。
 * @param {Array} rows    [{ key, values }]
 * @param {Array} removes [key]
 * @returns {{touched: string[], removed: string[]}}
 */
async function saveBatch(rows, removes) {
  const m = await readUnitMap();
  // 顶级汇总单位不可写（其参数由下级自动汇总），防止绕过前端直接调接口
  const autoKeys = new Set();
  for (const u of await unitOptions()) if (u.auto) autoKeys.add(u.key);
  const touched = [];
  (Array.isArray(rows) ? rows : []).forEach((r) => {
    const key = String((r && r.key) || '').trim();
    if (!key || autoKeys.has(key)) return;
    const next = applyPatch(normalize(m[key]), (r && r.values) || {});
    if (PARAMS.some((p) => next[p.key] !== '')) m[key] = next;
    else delete m[key];
    touched.push(key);
  });
  const removed = [];
  (Array.isArray(removes) ? removes : []).forEach((k) => {
    const key = String(k || '').trim();
    if (!key) return;
    delete m[key];
    removed.push(key);
  });
  await writeUnitMap(m);
  return { touched, removed };
}

/**
 * 全部单位清单（登记单位 + 台账中出现但未登记的单位 + 参数表里残留的条目）。
 * 每项带 values（该单位已设置的参数，未设置为空串）与 hasOwn。
 * 登记单位按「单位管理」页的显示顺序排列（父在前、下级紧跟、同级按 sort 升序），
 * 顺序调整后本表同步变化；台账未登记单位与残留条目排在最后。
 */
async function unitOptions() {
  const rows = await repo.units.list();
  // 与 web/src/08-admin.js 的 walk() 同规则：同级按 sort，再按名称兜底，然后深度优先展开
  const cmp = (a, b) => (Number(a.sort || 0) - Number(b.sort || 0))
    || String(a.name).localeCompare(String(b.name), 'zh-CN');
  const byParent = new Map();
  rows.forEach((u) => {
    const p = String(u.parent || '');
    if (!byParent.has(p)) byParent.set(p, []);
    byParent.get(p).push(u);
  });
  byParent.forEach((arr) => arr.sort(cmp));
  const ordered = [];
  const visited = new Set();
  const walk = (pid, depth) => {
    for (const u of (byParent.get(pid) || [])) {
      if (visited.has(u.id)) continue; // 脏数据成环时跳过，避免死循环
      visited.add(u.id);
      ordered.push({ u, depth });
      walk(u.id, depth + 1);
    }
  };
  walk('', 0);
  // 父级指向已删除单位的历史数据：按 sort 追加，不能丢
  rows.slice().sort(cmp).forEach((u) => {
    if (!visited.has(u.id)) { visited.add(u.id); ordered.push({ u, depth: 0 }); }
  });
  const rank = new Map(ordered.map((x, i) => [x.u.id, i]));
  const out = ordered.map(({ u, depth }) => ({
    key: u.id, name: u.name, depth, virtual: false,
  }));
  const known = new Set(rows.map((u) => u.name));
  let used = [];
  try {
    used = (await repo.assets.distinct('unit', null)) || [];
  } catch (e) { used = []; }
  used
    .map((n) => String(n || '').trim())
    .filter((n) => n && n !== '未填写' && !known.has(n))
    .forEach((n) => out.push({ key: VIRTUAL_PREFIX + n, name: n, depth: 0, virtual: true }));

  const m = await readUnitMap();
  out.forEach((u) => {
    u.values = normalize(m[u.key]);
    u.hasOwn = PARAMS.some((p) => u.values[p.key] !== '');
  });
  // 顶级单位（如「国家税务总局重庆市税务局」）是汇总单位：不单独维护参数，
  // 自动 = 全部下级单位参数之和（截止日期取最晚），界面只读。用层级判定而非写死名字。
  const roots = await repo.units.list();
  for (const row of out) {
    if (row.virtual || row.orphan) continue;
    const unit = roots.find((x) => x.id === row.key);
    if (!unit || org.levelOf(unit) !== 0 || org.childrenOf(unit.id).length === 0) continue;
    // 后代（直接 + 间接）的 key 集合
    const descIds = new Set(org.descendantUnits(unit).map((x) => x.id));
    const agg = DEFAULT_REPORT();
    const seen = {};
    PARAMS.forEach((p) => { seen[p.key] = false; });
    out.forEach((child) => {
      if (!descIds.has(child.key)) return;
      const cv = normalize(m[child.key]);
      PARAMS.forEach((p) => {
        const v = cv[p.key];
        if (v === '' || v === undefined || v === null) return;
        seen[p.key] = true;
        if (p.key === 'asOf') { if (!agg.asOf || String(v) > String(agg.asOf)) agg.asOf = String(v); return; }
        agg[p.key] = (agg[p.key] || 0) + Number(v);
      });
    });
    PARAMS.forEach((p) => { if (p.key !== 'asOf' && !seen[p.key]) agg[p.key] = ''; });
    row.auto = true;              // 前端据此只读渲染
    row.autoValues = agg;         // 下级汇总值
    row.values = agg;             // 展示与合计都用汇总值
  }
  // 参数表里残留、单位表与台账都找不到的条目也要列出（否则清不掉）
  const seen = new Set(out.map((u) => u.key));
  for (const k of Object.keys(m)) {
    if (seen.has(k)) continue;
    const nm = await nameOfKey(k);
    const vals = normalize(m[k]);
    out.push({
      key: k, name: nm || k, depth: 0, virtual: true, orphan: true,
      values: vals, hasOwn: PARAMS.some((p) => vals[p.key] !== ''),
    });
  }
  // 登记单位按单位管理顺序；台账未登记单位 / 参数表残留条目排最后，各自按名称
  out.sort((a, b) => {
    if (a.virtual !== b.virtual) return a.virtual ? 1 : -1;
    if (!a.virtual) {
      const ai = rank.has(a.key) ? rank.get(a.key) : 1e9;
      const bi = rank.has(b.key) ? rank.get(b.key) : 1e9;
      if (ai !== bi) return ai - bi;
    }
    return String(a.name).localeCompare(String(b.name), 'zh-CN');
  });
  return out;
}

/* ------------------------------ 汇总（系统设置可代录） ------------------------------ */

/**
 * 全部单位的参数与合计。
 * 合计规则：数值项把各单位的已填值相加，全部为空则该项记为 null（表示「未设置」，
 * 报告改走兜底推算）；截止日期取各单位中最晚的一个。
 */
async function summary() {
  const units = await unitOptions();
  const totals = {};
  const anySet = {};
  PARAMS.forEach((p) => { totals[p.key] = p.key === 'asOf' ? '' : null; anySet[p.key] = false; });

  units.forEach((u) => {
    if (u.auto) return; // 顶级汇总单位的值已包含在下级里，不重复计入合计
    PARAMS.forEach((p) => {
      const v = u.values[p.key];
      if (v === '' || v === undefined || v === null) return;
      anySet[p.key] = true;
      if (p.key === 'asOf') {
        if (!totals.asOf || String(v) > String(totals.asOf)) totals.asOf = String(v);
        return;
      }
      totals[p.key] = (totals[p.key] || 0) + Number(v);
    });
  });
  PARAMS.forEach((p) => { if (p.key !== 'asOf' && !anySet[p.key]) totals[p.key] = null; });

  return {
    mode: 'summary',
    params: PARAMS,
    rows: units.map((u) => ({
      key: u.key, name: u.name, depth: u.depth || 0, virtual: !!u.virtual, orphan: !!u.orphan,
      hasOwn: u.hasOwn, values: u.values,
      auto: !!u.auto, autoValues: u.autoValues || null,
    })),
    totals,
    unitCount: units.filter((u) => !u.auto).length,
    setCount: units.filter((u) => !u.auto && u.hasOwn).length,
  };
}

/* ------------------------------ 报告取数 ------------------------------ */

/**
 * 按统计范围解析出生效参数：范围内各单位参数之和。
 * @param {Object} opt { unit: 查询里指定的单位名（支持逗号分隔）, unitMode: exact 时不展开下级, unitNames: 范围内出现的单位名 }
 * @returns { params, source: 'unit'|'sum'|'none', unitName, units, count }
 *   params 中未汇总到的项为空串 —— report.js 会继续走兜底推算。
 *
 * 注意：区域组 / 自定义组会传 `unit=甲,乙&unitMode=exact`。早期版本把整个
 * 「甲,乙」当作一个单位名去查，导致报告参数汇总不到、退化为台账推算（人数/科室数错误）。
 * 这里按逗号拆开逐个汇总，并尊重 unitMode=exact 不再展开下级。
 */
async function resolve(opt) {
  const o = opt || {};
  const names = Array.isArray(o.unitNames) ? o.unitNames : [];
  const q = String(o.unit || '').trim();
  const exact = String(o.unitMode || '') === 'exact';
  const wanted = q.split(',').map((s) => s.trim()).filter(Boolean);

  // 统计范围：exact（区域组/自定义组）只取列出的单位；否则取「本单位 + 全部下级」
  const set = new Set();
  if (wanted.length) {
    wanted.forEach((n) => {
      if (exact) set.add(n);
      else org.namesOfName(n).forEach((x) => set.add(x));
    });
  } else {
    names.forEach((n) => org.namesOfName(String(n || '')).forEach((x) => set.add(x)));
  }

  const map = await readUnitMap();
  const sums = {};
  const anySet = {};
  PARAMS.forEach((p) => { sums[p.key] = p.key === 'asOf' ? '' : null; anySet[p.key] = false; });

  const used = [];
  for (const nm of set) {
    const key = await keyOfName(nm);
    // 顶级汇总单位自身的参数由下级求和体现，跳过它自己的残留设置，避免重复计数
    if (await isAutoUnit(key)) continue;
    const v = normalize(map[key]);
    const hit = PARAMS.some((p) => v[p.key] !== '');
    if (!hit) continue;
    used.push(nm);
    PARAMS.forEach((p) => {
      const val = v[p.key];
      if (val === '' || val === undefined || val === null) return;
      anySet[p.key] = true;
      if (p.key === 'asOf') {
        if (!sums.asOf || String(val) > String(sums.asOf)) sums.asOf = String(val);
        return;
      }
      sums[p.key] = (sums[p.key] || 0) + Number(val);
    });
  }

  const params = DEFAULT_REPORT();
  PARAMS.forEach((p) => {
    if (p.key === 'asOf') { params.asOf = sums.asOf || ''; return; }
    params[p.key] = anySet[p.key] ? sums[p.key] : '';
  });

  const source = used.length === 0 ? 'none' : (used.length === 1 ? 'unit' : 'sum');
  return {
    params,
    source,
    unitName: used.length === 1 ? used[0] : '',
    units: used,
    count: used.length,
  };
}

/* ------------------------------ 设置页视图 ------------------------------ */

/** 单个单位的编辑视图；顶级汇总单位只读（参数由下级自动汇总） */
async function unitView(key) {
  const unit = await repo.units.byId(key);
  const isRoot = !!unit && org.levelOf(unit) === 0 && org.childrenOf(unit.id).length > 0;
  const values = isRoot ? (await unitOptions()).find((u) => u.key === key) : null;
  return {
    mode: 'unit',
    canEdit: !isRoot,
    readOnly: isRoot,
    params: PARAMS,
    values: values ? values.values : await getUnit(key),
    unitKey: key,
    unitName: await nameOfKey(key),
  };
}

/**
 * 设置页视图：
 *   · 系统管理员未指定单位 → 可编辑汇总（canEdit: true，可在汇总表代各单位录入）
 *   · 系统管理员指定单位   → 该单位编辑视图（供接口排错用）
 *   · 单位管理员           → 固定本单位编辑视图
 * @returns {Object|null} null 表示无权（未绑定单位的非系统管理员）
 */
async function viewFor(user, unitKey) {
  if (org.isSysAdmin(user)) {
    if (!unitKey) return Object.assign(await summary(), { canEdit: true });
    return await unitView(unitKey);
  }
  const u = org.unitOfUser(user);
  if (!u) return null;
  return await unitView(u.id);
}

module.exports = {
  PARAMS, PARAM_MAP, GLOBAL_KEY, UNITS_KEY, VIRTUAL_PREFIX,
  get, summary, resolve, viewFor, unitView,
  getUnit, setUnit, resetUnit, saveBatch, keyOfName, nameOfKey, unitOptions, isAutoUnit,
};
