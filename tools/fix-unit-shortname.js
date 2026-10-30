'use strict';
/**
 * 增加「单位简称」列（幂等，可反复执行）。
 *
 * 简称用于左侧单位树显示；资产台账的「所属单位」仍用全称。
 * 历史单位没有简称，统一回填为全称，之后由系统管理员在单位管理里改成想要的简称。
 *
 * 用法：node tools/fix-unit-shortname.js [--dry-run]
 */
const db = require('../server/lib/mysql.js');

(async () => {
  const dry = process.argv.includes('--dry-run');
  if (!(await db.ping().catch(() => null))) { console.log('连不上 MySQL，请先启动数据库'); return; }
  const r0 = await db.queryRaw('SELECT DATABASE() AS d');
  console.log(`数据库：${r0[0].d}${dry ? '（演练模式，不改动）' : ''}`);

  const lim = await db.columnLimits('units');
  if (lim.short_name) {
    console.log('  · short_name 列已存在，跳过建列');
  } else {
    console.log('  → 新增 units.short_name VARCHAR(200)');
    if (!dry) {
      await db.exec("ALTER TABLE `units` ADD COLUMN `short_name` VARCHAR(200) NOT NULL DEFAULT '' COMMENT '单位简称（左侧单位树显示用，必填）' AFTER `name`");
    }
  }

  const rows = await db.queryRaw("SELECT COUNT(*) c FROM `units` WHERE IFNULL(`short_name`, '') = ''");
  const n = Number(rows[0].c) || 0;
  if (n) {
    console.log(`  → ${n} 个单位缺简称，回填为全称`);
    if (!dry) await db.exec("UPDATE `units` SET `short_name` = `name` WHERE IFNULL(`short_name`, '') = ''");
  } else {
    console.log('  · 所有单位都已有简称');
  }
  console.log(dry ? '演练结束，未做改动' : '完成');
  await db.close().catch(() => {});
})().catch((e) => { console.error('失败：', e.message); process.exit(1); });
