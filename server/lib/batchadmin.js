'use strict';
/**
 * batchadmin —— 批量新增用户 / 单位：Excel 表头识别、行抽取与模板生成。
 *
 * 这里只做「文件 → 结构化行」，业务校验（重名、角色、单位登记情况、权限）与落库
 * 都在 server.js 里复用单条新增的规则，避免两套逻辑漂移。
 */
const { parseExcel } = require('./xlsx.js');
const { buildXlsx } = require('./xlsx-writer.js');

/** 表头归一化：去掉括号说明（（必填）/（单位全称）等）、空白与标点，转小写 */
function normHeader(s) {
  return String(s == null ? '' : s)
    .replace(/[（(][^)）]*[)）]/g, '')
    .replace(/[\s:：*＊·、,，.。/\\_-]/g, '')
    .toLowerCase();
}

/** 字段定义：label 用于模板与提示，aliases 用于表头匹配（均先经 normHeader） */
const SPECS = {
  users: [
    { key: 'username', label: '用户名', required: true, guide: '登录账号，必填且不能与已有用户重复。', aliases: ['用户名', '账号', '登录名', '用户账号', '登录账号'] },
    { key: 'name', label: '姓名（单位简称）', guide: '账号显示名，留空则同用户名。', aliases: ['姓名', '用户姓名', '显示名', '名称', '姓名单位简称'] },
    { key: 'role', label: '角色', required: true, guide: '系统管理员 / 单位管理员 / 数据录入员 / 只读浏览员（也可填 admin / unitadmin / editor / viewer）。', aliases: ['角色', '用户角色', '权限角色', '权限', '角色名称'] },
    { key: 'unit', label: '所属单位（单位全称）', guide: '须与「单位管理」里的单位全称一致；系统管理员可不填（视为全量可见）。', aliases: ['所属单位', '单位全称', '单位名称', '所属单位单位全称', '单位'] },
    { key: 'password', label: '初始密码', guide: '留空则使用默认密码 123456；填写时至少 6 位。', aliases: ['初始密码', '密码', '登录密码', '初始口令', '口令'] },
  ],
  units: [
    { key: 'name', label: '单位全称（必填）', required: true, guide: '资产台账「所属单位」按此名称匹配，全库唯一。', aliases: ['单位全称', '单位名称', '全称'] },
    { key: 'shortName', label: '单位简称（必填）', required: true, guide: '左侧单位树显示用，全库唯一。', aliases: ['单位简称', '简称'] },
    { key: 'parent', label: '上级单位（必填）', guide: '填单位全称或简称；须已登记，或写在本文件更靠前的行（系统会按顺序创建）。留空为顶级单位。', aliases: ['上级单位', '上级', '父单位', '上级单位名称', '上级单位全称'] },
    { key: 'code', label: '单位代码（非必填）', guide: '可留空。', aliases: ['单位代码', '代码', '编码', '单位编码'] },
  ],
};

/**
 * 解析 Excel：自动在前 12 行里找「命中字段最多」的一行作为表头。
 * @returns { sheetName, headerRow, headers, mapping, columns, rows, missing }
 *   rows: [{ line, values: { key: 文本 } }]
 */
function parseSheet(buf, kind) {
  const spec = SPECS[kind];
  if (!spec) throw new Error('未知的批量类型');
  const p = parseExcel(buf);
  const sheetName = p.sheetNames[0];
  const grid = p.sheets[sheetName] || [];
  const aliasOf = new Map();
  spec.forEach((f) => f.aliases.forEach((a) => aliasOf.set(normHeader(a), f.key)));

  let best = -1, bestMap = [], bestHit = 0;
  for (let i = 0; i < Math.min(grid.length, 12); i++) {
    const cells = (grid[i] || []).map((c) => (c == null ? '' : String(c)));
    const map = cells.map((c) => aliasOf.get(normHeader(c)) || '');
    const hit = new Set(map.filter(Boolean)).size;
    if (hit > bestHit) { bestHit = hit; best = i; bestMap = map; }
  }
  if (best < 0 || bestHit < 2) {
    throw new Error('未能识别表头行，请使用系统提供的模板（首行含「用户名」或「单位全称」等列名）');
  }

  const headers = (grid[best] || []).map((c) => (c == null ? '' : String(c).trim()));
  // 同一字段被多列命中时只保留第一列，避免后面的列悄悄覆盖
  const seen = new Set();
  const mapping = bestMap.map((k) => {
    if (!k || seen.has(k)) return '';
    seen.add(k);
    return k;
  });
  const missing = spec.filter((f) => f.required && mapping.indexOf(f.key) < 0).map((f) => f.label);

  const rows = [];
  for (let i = best + 1; i < grid.length; i++) {
    const cells = grid[i] || [];
    const values = {};
    let filled = 0;
    mapping.forEach((k, ci) => {
      if (!k) return;
      const v = cells[ci] == null ? '' : String(cells[ci]).trim();
      values[k] = v;
      if (v) filled++;
    });
    if (!filled) continue;
    const first = String(cells[0] == null ? '' : cells[0]).trim();
    if (/^(填表说明|填写说明|示例|说明|注：|备注：)/.test(first)) continue;
    rows.push({ line: i + 1, values });
  }
  return {
    sheetName, headerRow: best + 1, headers, mapping,
    columns: spec.map((f) => ({ key: f.key, label: f.label, required: !!f.required, matched: mapping.indexOf(f.key) >= 0 })),
    rows, missing,
  };
}

/** 生成与 SPECS 对应的模板 xlsx（Sheet1 一行表头 + 填写说明工作表） */
function buildTemplate(kind) {
  const spec = SPECS[kind];
  if (!spec) throw new Error('未知的批量类型');
  const head = spec.map((f) => f.label);
  const guide = [['列名', '是否必填', '填写说明']].concat(
    spec.map((f) => [f.label, f.required ? '必填' : '选填', f.guide])
  );
  return buildXlsx([
    { name: 'Sheet1', rows: [head], colWidths: spec.map(() => 26), colWidthUnit: 'char' },
    { name: '填写说明', rows: guide, colWidths: [28, 12, 70], colWidthUnit: 'char' },
  ]);
}

module.exports = { SPECS, normHeader, parseSheet, buildTemplate };
