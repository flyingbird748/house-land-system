'use strict';
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const { parseExcel } = require('../server/lib/xlsx.js');
const { coerce } = require('../server/lib/schema.js');

// 1) 用 SheetJS 造一个真实的 .xls（BIFF8）测试文件
const wsData = [
  ['房屋土地统计表'],                                  // 合并表头行
  ['资产名称', '所属单位', '产权面积（㎡）', '投入使用日期', '资产编号'],
  ['办公楼A', '某单位', 1200.5, new Date(2021, 0, 15), 'A001'],
  ['住宅B', '某单位', 88, new Date(2023, 5, 30), 'B002'],
  ['车库C', '其他单位', 30, null, 'C003'],
];
const ws = XLSX.utils.aoa_to_sheet(wsData);
// 把第 1 行 A1 合并到 E1（模拟真实模板的合并表头）
ws['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 4 } }];
const ws2 = XLSX.utils.aoa_to_sheet([['第二表', '说明'], ['x', '仅说明用']]);
const wb = XLSX.utils.book_new();
XLSX.utils.book_append_sheet(wb, ws, '统计表');
XLSX.utils.book_append_sheet(wb, ws2, '说明');
const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xls' });

console.log('生成的 .xls 大小:', buf.length, 'bytes');
console.log('OLE2 签名:', buf.slice(0, 8).toString('hex'));

// 2) 解析
const t0 = Date.now();
const { sheetNames, sheets } = parseExcel(buf);
console.log('解析耗时:', Date.now() - t0, 'ms');
console.log('工作表:', sheetNames);

const rows = sheets['统计表'];
console.log('尺寸:', rows.length, 'x', (rows[0] || []).length);
console.log('第0行(合并填充后):', JSON.stringify(rows[0]));
console.log('第1行(表头):', JSON.stringify(rows[1]));
console.log('第2行(数据):', JSON.stringify(rows[2]));

// 3) 模拟导入逻辑对日期字段做归一化
const useDate = rows[2][3];  // 2021-01-15 的序列号
console.log('\n日期单元格原始值类型:', typeof useDate, '值:', useDate);
console.log('coerce(useDate):', coerce('useDate', useDate));
const useDate2 = rows[3][3];
console.log('coerce(useDate) 第二行:', coerce('useDate', useDate2));

// 4) 数字 / 字符串字段
console.log('coerce(area) 第2行:', coerce('area', rows[2][2]));
console.log('coerce(name) 第2行:', coerce('name', rows[2][0]));

// 5) 第二个工作表
console.log('\n第二表首行:', JSON.stringify(sheets['说明'][0]));

// 保存一份样本到桌面，方便人工核验
const out = path.join(process.env.USERPROFILE || process.env.HOME, 'Desktop', 'xls解析测试样本.xls');
fs.writeFileSync(out, buf);
console.log('\n已写出样本文件:', out);
