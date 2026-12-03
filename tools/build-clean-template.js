'use strict';
/**
 * 生成「干净版」内置导入模板（不依赖任何外部源表、不含单位名称）。
 *
 * 列顺序严格对齐 2026-11-05 版《房产土地统计表》的 40 列；列名用规范写法
 * （去掉原表多余空格），每列都能被 schema.buildHeaderMap 匹配到系统字段。
 * 结构与旧内置模板等价：第 1-4 行合并表头、第 5 行序号、第 6 行填表说明、
 * 第 7 行起填写数据，另附「填写说明」工作表。
 *
 * 用法：
 *   node tools/build-clean-template.js [输出路径]
 * 默认输出 server/assets/import-template.xlsx。
 * 三方同步时可分别指定输出路径。
 */
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const { parseExcel } = require(path.join(ROOT, 'server/lib/xlsx.js'));
const schema = require(path.join(ROOT, 'server/lib/schema.js'));
const { buildXlsx, colName } = require(path.join(ROOT, 'server/lib/xlsx-writer.js'));

/** 新台账的 40 列顺序（与用户提供的 11.5 修改版一致，列名规范化） */
const HEADERS = [
  '行次', '单位', '资产名称', '资产系统内资产名称', '坐落位置', '是否有产权', '产权面积', '当前使用状态',
  '使用单位', '所在单位实际人数', '所在单位编制人数', '人均办公用房使用面积', '资产编号', '建筑结构',
  '产权形式', '产权证号', '资产分类', '资产用途', '原值', '投入使用日期', '取得日期', '房龄',
  '是否大修', '大修时间', '大修金额', '是否长期闲置', '长期闲置起始时间', '是否阶段性闲置',
  '阶段性闲置起始时间', '出租出借', '出租出借单位（个人）', '出租出借截止期限', '出租收益',
  '租入借入', '租入借入单位（个人）', '租入借入截止期限', '租入租金', '是否历史遗留问题',
  '是否混合使用', '备注',
];

const STYLES = [
  { font: { bold: true, size: 11, color: 'FF1F3864' }, fill: 'FFD9E1F2', border: true, align: { h: 'center', v: 'center', wrap: true } },
  { font: { bold: true, size: 10, color: 'FF7F6000' }, fill: 'FFFFF2CC', border: true, align: { h: 'center', v: 'center', wrap: true } },
  { font: { size: 10, color: 'FF7F6000' }, fill: 'FFFFF9E6', border: true, align: { h: 'left', v: 'top', wrap: true } },
  { font: { size: 11 }, border: true, align: { h: 'left', v: 'center', wrap: true } },
  { font: { size: 11 }, border: true, align: { h: 'right', v: 'center' }, numFmt: 'num2' },
  { font: { size: 11 }, border: true, align: { h: 'center', v: 'center' }, numFmt: 'int' },
  { font: { size: 11 }, border: true, align: { h: 'center', v: 'center' }, numFmt: 'date' },
  { font: { bold: true, size: 14, color: 'FF1F3864' }, fill: 'FFFFFFFF', align: { h: 'left', v: 'center' } },
  { font: { size: 10, color: 'FF606060' }, align: { h: 'left', v: 'center', wrap: true } },
  { font: { bold: true, size: 11, color: 'FFFFFFFF' }, fill: 'FF4472C4', border: true, align: { h: 'center', v: 'center', wrap: true } },
  { font: { size: 10 }, border: true, align: { h: 'left', v: 'top', wrap: true } },
];

const TYPE_LABEL = { text: '文本', textarea: '多行文本', number: '数值', date: '日期', enum: '选项' };

const colMap = schema.buildHeaderMap(HEADERS);
const missing = HEADERS.filter((h, i) => !colMap[i]);
if (missing.length) {
  console.error('以下表头未匹配到系统字段，请先更新 schema.FIELDS：', missing.join('、'));
  process.exit(1);
}

function colStyle(i) {
  const f = schema.FIELD_MAP.get(colMap[i]);
  if (!f) return 3;
  if (f.type === 'date') return 6;
  if (f.type === 'number') return f.key === 'age' || /人数/.test(f.label) ? 5 : 4;
  return 3;
}

function noteOf(i) {
  const f = schema.FIELD_MAP.get(colMap[i]);
  if (!f) return '';
  let s = '';
  if (f.type === 'date') s = '日期格式 YYYY-MM-DD';
  else if (f.type === 'number') s = '填写数字' + (f.unit ? '（' + f.unit + '）' : '');
  else if (f.type === 'enum' && f.options && f.options.length) s = '可选：' + f.options.join(' / ');
  else if (f.maxLength) s = '最多 ' + f.maxLength + ' 字';
  if (f.required) s = (s ? s + '，' : '') + '必填';
  return s;
}

function optionText(i) {
  const f = schema.FIELD_MAP.get(colMap[i]);
  if (!f) return '';
  if (f.options && f.options.length) return f.options.join(' / ');
  if (f.type === 'date') return 'YYYY-MM-DD';
  if (f.type === 'number') return f.unit ? '单位：' + f.unit : '数字';
  if (f.maxLength) return '最多 ' + f.maxLength + ' 字';
  return '';
}

/* ------------------------------ 汇总表 ------------------------------ */
const sheetRows = [];
sheetRows.push(HEADERS.map((h) => ({ v: h, s: 0 })));
for (let r = 1; r < 4; r++) sheetRows.push(HEADERS.map(() => ({ v: '', s: 0 })));
sheetRows.push(HEADERS.map((h, i) => ({ v: i === 0 ? '序号' : i, s: 1 })));
sheetRows.push(HEADERS.map((h, i) => ({ v: noteOf(i), s: 2 })));
sheetRows.push(HEADERS.map((h, i) => ({ v: '', s: colStyle(i) })));

const merges = HEADERS.map((h, i) => `${colName(i)}1:${colName(i)}4`);
const colWidths = HEADERS.map((h, i) => {
  const f = schema.FIELD_MAP.get(colMap[i]);
  return Math.min(40, Math.max(9, ((f && f.width) || 110) / 7));
});
const rowHeights = [19.5, 19.5, 19.5, 19.5, 19.5, 111.95, 19.5];

/* ------------------------------ 填写说明表 ------------------------------ */
const guideRows = [];
guideRows.push([{ v: '房产土地导入模板 · 字段填写说明', s: 7 }]);
guideRows.push([{ v: '「汇总」表第 1-4 行为表头（合并单元格），第 5 行为序号行，第 6 行为填表说明，请从第 7 行开始填写数据。导入时序号行与说明行会自动跳过；列按表头文本识别，与列顺序无关。', s: 8 }]);
guideRows.push([]);
guideRows.push(['列序', 'Excel 表头', '系统字段', '类型', '必填', '可选值 / 格式', '填写说明'].map((t) => ({ v: t, s: 9 })));
HEADERS.forEach((h, i) => {
  const f = schema.FIELD_MAP.get(colMap[i]);
  guideRows.push([
    { v: colName(i), s: 10 },
    { v: h, s: 10 },
    { v: f ? f.label : '（未匹配）', s: 10 },
    { v: f ? (TYPE_LABEL[f.type] || f.type) : '-', s: 10 },
    { v: f && f.required ? '必填' : '', s: 10 },
    { v: optionText(i), s: 10 },
    { v: noteOf(i) || '按台账实际内容填写', s: 10 },
  ]);
});

const buf = buildXlsx([
  {
    name: '汇总', rows: sheetRows, colWidths, colWidthUnit: 'char',
    colStyles: HEADERS.map((h, i) => colStyle(i)), rowHeights, merges,
    freeze: { row: 6, col: 2 }, styles: STYLES,
  },
  {
    name: '填写说明', rows: guideRows,
    colWidths: [8, 28, 26, 12, 8, 34, 60], colWidthUnit: 'char',
    merges: ['A1:G1', 'A2:G2'], styles: STYLES,
  },
]);

const OUT = process.argv[2] || path.join(ROOT, 'server/assets/import-template.xlsx');
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, buf);

/* ------------------------------ 回读自检 ------------------------------ */
const back = parseExcel(buf);
const backRows = back.sheets[back.sheetNames[0]];
let best = -1, bestScore = 0;
for (let i = 0; i < Math.min(30, backRows.length); i++) {
  const score = backRows[i].filter((c) => c != null && schema.matchField(c)).length;
  if (score > bestScore) { bestScore = score; best = i; }
}
const backMap = schema.buildHeaderMap((backRows[best] || []).map((h) => (h == null ? '' : String(h))));
const matched = backMap.filter(Boolean).length;
console.log('输出:', OUT, '（' + (buf.length / 1024).toFixed(1) + ' KB）');
console.log('工作表:', back.sheetNames.join(' / '), '｜列数:', HEADERS.length, '｜表头行:', best + 1);
console.log('回读校验: 字段匹配', matched, '/', HEADERS.length, matched === HEADERS.length ? '全部命中' : '存在未匹配列');
if (matched !== HEADERS.length) process.exit(1);
