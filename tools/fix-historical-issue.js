'use strict';
/**
 * 增加「是否历史遗留问题」列（幂等，可反复执行）。
 *
 * 该字段用于台账勾选：勾选为「是」的房产在地图上用褐色点位表示
 * （与「已拆除」「入驻行政服务中心」同色）。
 * 历史数据保持为空（视为否），由各单位在台账里自行勾选。
 *
 * 用法：node tools/fix-historical-issue.js [--dry-run]
 */
const db = require('../server/lib/mysql.js');

(async () => {
  const dry = process.argv.includes('--dry-run');
  if (!(await db.ping().catch(() => null))) { console.log('连不上 MySQL，请先启动数据库'); return; }
  const r0 = await db.queryRaw('SELECT DATABASE() AS d');
  console.log(`数据库：${r0[0].d}${dry ? '（演练模式，不改动）' : ''}`);

  const lim = await db.columnLimits('assets');
  if (lim.historical_issue) {
    console.log('  · assets.historical_issue 列已存在，跳过建列');
  } else {
    console.log('  → 新增 assets.historical_issue VARCHAR(8)');
    if (!dry) {
      await db.exec("ALTER TABLE `assets` ADD COLUMN `historical_issue` VARCHAR(8) NOT NULL DEFAULT '' COMMENT '是否历史遗留问题（是/否）' AFTER `lease_rent`");
    }
  }
  console.log(dry ? '演练结束，未做改动' : '完成');
  await db.close().catch(() => {});
})().catch((e) => { console.error('失败：', e.message); process.exit(1); });
