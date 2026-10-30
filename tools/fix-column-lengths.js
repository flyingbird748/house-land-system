'use strict';
/**
 * 加宽容易溢出的文本列（幂等，可反复执行）。
 *
 * 起因：导入 Excel 时报错 "Data too long for column 'title_no' at row 1"——
 * 实际台账里一处房产常挂多个产权证号，200 字不够用。
 * 这里把产权证号类列加宽到 500；新装的库直接从 schema.sql 就是 500。
 *
 * 用法：node tools/fix-column-lengths.js [--dry-run]
 */
const path = require('path');
const db = require('../server/lib/mysql.js');

const TARGETS = [
  { table: 'assets', column: 'title_no', len: 500 },
  { table: 'assets', column: 'multi_share_title_no', len: 500 },
  { table: 'assets', column: 'split_title_no', len: 500 },
];

(async () => {
  const dry = process.argv.includes('--dry-run');
  const pong = await db.ping().catch(() => null);
  if (!pong) { console.log('连不上 MySQL，请先启动数据库'); return; }

  const rows0 = await db.queryRaw('SELECT DATABASE() AS d');
  console.log(`数据库：${rows0[0].d}${dry ? '（演练模式，不改动）' : ''}`);

  let changed = 0;
  for (const t of TARGETS) {
    // 注意：MySQL 8 从 information_schema 取回的列名是大写，这里统一用 columnLimits() 读
    const lim = await db.columnLimits(t.table);
    const cur = lim[t.column] || 0;
    if (!cur && !Object.keys(lim).length) { console.log(`  · ${t.table} 表不存在，跳过`); continue; }
    if (!cur) { console.log(`  · ${t.table}.${t.column} 不存在，跳过`); continue; }
    if (cur >= t.len) { console.log(`  · ${t.table}.${t.column} 已是 ${cur}，无需变更`); continue; }
    console.log(`  → ${t.table}.${t.column}: ${cur} → ${t.len}`);
    if (!dry) {
      await db.exec(`ALTER TABLE \`${t.table}\` MODIFY \`${t.column}\` VARCHAR(${t.len}) NOT NULL DEFAULT ''`);
      changed++;
    }
  }
  console.log(dry ? '演练结束，未做改动' : `完成，已加宽 ${changed} 列`);
  await db.close().catch(() => {});
})().catch((e) => { console.error('失败：', e.message); process.exit(1); });
