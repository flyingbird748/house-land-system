'use strict';
/**
 * 老库升级：幂等补齐 assets 表的新增列，并让备注列保持 TEXT。
 *
 * 为什么需要：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列。
 * 用户从旧版本升级后，若只跑 tools/init-db.js，新字段写不进去（被列白名单丢掉）。
 * 本模块被 tools/init-db.js 在每次初始化末尾调用，因此双击启动脚本 / Docker 启动
 * 都会自动完成迁移；也可单独执行：
 *
 *   node tools/ensure-columns.js [--dry-run]
 *   DB_NAME=estate_admin node tools/ensure-columns.js
 *
 * 备注列：数据库一律 TEXT（可容纳长文本）；产品层「最多 2000 字」由
 * schema.FIELDS 的 maxLength + 前端 maxlength + coerce 截断实现，不靠收窄列类型。
 */
const db = require('../server/lib/mysql.js');

/** 老库需要补齐的列（顺序即 ADD COLUMN 顺序，位置不影响功能） */
const NEW_COLUMNS = [
  { name: 'use_status_detail', ddl: "VARCHAR(200) NOT NULL DEFAULT '' COMMENT '详细使用状态'" },
  { name: 'historical_issue', ddl: "VARCHAR(8) NOT NULL DEFAULT '' COMMENT '是否历史遗留问题（是/否）'" },
  { name: 'mixed_use', ddl: "VARCHAR(16) NOT NULL DEFAULT '' COMMENT '是否混合使用（是/否）'" },
  { name: 'idle_long_start', ddl: "VARCHAR(64) NOT NULL DEFAULT '' COMMENT '长期闲置起始时间'" },
  { name: 'idle_stage_start', ddl: "VARCHAR(64) NOT NULL DEFAULT '' COMMENT '阶段性闲置起始时间'" },
  { name: 'rent_party', ddl: "VARCHAR(200) NOT NULL DEFAULT '' COMMENT '出租出借单位（个人）'" },
  { name: 'lease_party', ddl: "VARCHAR(200) NOT NULL DEFAULT '' COMMENT '租入借入单位（个人）'" },
];

async function describeAssets(conn) {
  const [rows] = await conn.query(
    'SELECT COLUMN_NAME AS c, DATA_TYPE AS t, CHARACTER_MAXIMUM_LENGTH AS l '
    + 'FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    ['assets']
  );
  const out = {};
  for (const r of rows) {
    const name = String(r.c || r.C || '').toLowerCase();
    if (!name) continue;
    out[name] = {
      type: String(r.t || r.T || '').toLowerCase(),
      len: Number(r.l || r.L || 0) || 0,
    };
  }
  return out;
}

/**
 * @param {Object} conn  mysql2/promise 连接（已 USE 目标库）
 * @param {Object} opts  { dryRun, log }
 * @returns {Promise<{added: string[], changed: string[]}>}
 */
async function ensureAssetColumns(conn, opts) {
  const log = (opts && opts.log) || (() => {});
  const dryRun = !!(opts && opts.dryRun);
  const cols = await describeAssets(conn);
  if (!Object.keys(cols).length) {
    log('  · assets 表不存在，跳过列升级');
    return { added: [], changed: [] };
  }

  const added = [];
  const changed = [];
  const run = async (sql) => { if (!dryRun) await conn.query(sql); };

  for (const col of NEW_COLUMNS) {
    if (cols[col.name]) continue;
    log(`  → 补列 assets.${col.name}`);
    await run(`ALTER TABLE \`assets\` ADD COLUMN \`${col.name}\` ${col.ddl}`);
    added.push(col.name);
  }

  // 备注：数据库保持 TEXT；若历史版本曾被收窄成 VARCHAR，则恢复（放宽，不丢数据）
  const rk = cols.remark;
  if (rk && rk.type !== 'text') {
    log(`  → assets.remark: ${rk.type}(${rk.len || '-'}) → TEXT`);
    await run("ALTER TABLE `assets` MODIFY `remark` TEXT COMMENT '备注'");
    changed.push('remark');
  }

  if (!added.length && !changed.length) log('  · assets 列结构已是最新，无需变更');
  return { added, changed };
}

/** 独立执行：用配置里的库连接，跑一次迁移 */
async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const cfg = db.config();
  console.log(`列升级：${cfg.user}@${cfg.host}:${cfg.port}/${cfg.database}${dryRun ? '（演练模式，不改动）' : ''}`);
  let mysql;
  try { mysql = require('mysql2/promise'); }
  catch (e) { console.error('缺少数据库驱动，请先执行 npm install'); process.exit(1); }
  const conn = await mysql.createConnection({
    host: cfg.host, port: cfg.port, user: cfg.user, password: cfg.password,
    database: cfg.database, charset: cfg.charset || 'utf8mb4',
  });
  try {
    const r = await ensureAssetColumns(conn, { dryRun, log: console.log });
    console.log(dryRun ? '演练结束，未做改动' : `完成：新增列 ${r.added.length} 个，修改列 ${r.changed.length} 个`);
  } finally {
    await conn.end().catch(() => {});
    await db.close().catch(() => {});
  }
}

module.exports = { ensureAssetColumns, NEW_COLUMNS };
if (require.main === module) {
  main().catch((e) => { console.error('列升级失败：' + db.friendlyError(e)); process.exit(1); });
}
