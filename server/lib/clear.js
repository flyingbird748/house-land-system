'use strict';
/**
 * 清除数据（系统设置 → 数据备份与恢复 → 清除数据）
 *
 * 目标：把系统恢复到「刚安装完」的状态——
 *   · 清空全部业务数据：资产台账、房产图片（记录 + 磁盘文件）、单位、用户、操作日志；
 *   · 清空全部系统配置：地图服务商与密钥、接口地址、默认视野、分析报告参数；
 *   · 重置业务主键序列，重建与全新安装一致的默认账号（admin / unitadmin）；
 *   · 重新生成服务端签名盐值，让所有已签发的登录令牌立即失效。
 *   · 保留：表结构、schema_meta、数据库连接配置 data/dbconfig.json。
 *
 * 安全设计：
 *   1. 仅系统管理员可调用（路由层 requireSysAdmin + 本模块二次兜底）；
 *   2. 必须提交确认串 CONFIRM_WORD，防止误触 / 脚本误调；
 *   3. 必须提交当前登录密码并校验，避免令牌被盗后被人一键清空；
 *   4. 进程内互斥锁，避免重复提交；
 *   5. 清空与重建默认账号放在同一个事务里，失败自动回滚，绝不留下「空库无账号」；
 *   6. 操作日志会保留一条本次清除记录，便于事后审计。
 *
 * 注意：清空后当前登录令牌立即失效，前端须主动登出并引导用默认账号重新登录。
 */

const fs = require('fs');
const db = require('./mysql.js');
const repo = require('./repo.js');
const store = require('./store.js');
const auth = require('./auth.js');
const time = require('./time.js');
const orgcache = require('./orgcache.js');
const mapcfg = require('./mapconfig.js');

/** 前端须原样输入这个确认串（用 ASCII，避免输入法全角/中文编码带来的比对歧义） */
const CONFIRM_WORD = 'CLEAR-ALL-DATA';

/** 整表清空的业务表（schema.sql 无外键，顺序仅按「先子后父」便于阅读） */
const BUSINESS_TABLES = ['images', 'assets', 'logs', 'users', 'units'];

/** 全新安装时 seq 表应有的 5 个 kind（tools/sql/schema.sql:207-208） */
const SEQ_KINDS = ['asset', 'user', 'log', 'unit', 'image'];

/** 防止并发重复提交（单进程内生效；多实例部署时由数据库行锁/运维约束） */
let running = false;

function err(status, msg) {
  return Object.assign(new Error(msg), { status });
}

/**
 * 在事务连接内重建默认账号。
 * 这里必须手写 INSERT 而不要调用 auth.ensureDefaultUsers()：后者走连接池的
 * 另一个连接，既看不到本事务未提交的删除，也无法与本事务一起回滚。
 * 密码哈希算法复用 auth.salt() / auth.hashPassword()，保证与登录校验完全一致。
 */
async function rebuildDefaultUsers(c) {
  const now = time.nowSql();
  const mk = async (username, name, role, password, n) => {
    const s = auth.salt();
    await c.exec(
      'INSERT INTO `users`'
        + ' (`id`,`username`,`name`,`role`,`unit`,`unit_id`,`salt`,`hash`,`disabled`,`created_at`,`last_login_at`)'
        + ' VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      [
        `user_${Date.now().toString(36)}_${n}`,
        username, name, role, '', '', s,
        auth.hashPassword(password, s),
        0, now, null,
      ]
    );
  };
  // 与 auth.ensureDefaultUsers() 完全一致：空库时创建这两个账号；
  // 单位表已清空，unitadmin 暂不绑定单位，和全新安装后的状态相同。
  await mk('admin', '系统管理员', 'admin', 'admin123', 1);
  await mk('unitadmin', '单位管理员', 'unitadmin', 'unitadmin123', 2);
}

/**
 * 执行清除。
 * @param {object} me    requireSysAdmin 返回的当前登录用户
 * @param {object} input { confirm, password }
 * @returns {Promise<object>} { ok, summary, before, defaults, notes }
 */
async function clearAll(me, input) {
  // 1) 权限兜底（路由层已校验，这里防止将来被别处直接调用时漏掉）
  if (!me || me.role !== 'admin') throw err(403, '仅系统管理员可清除数据');
  if (running) throw err(409, '清除操作正在进行中，请稍后重试');

  const b = input || {};
  // 2) 确认串
  if (String(b.confirm || '').trim() !== CONFIRM_WORD) {
    throw err(400, '确认串不正确，请输入 ' + CONFIRM_WORD);
  }
  // 3) 当前登录密码（令牌被盗也无法一键清空）
  if (!b.password) throw err(400, '请输入当前登录密码');
  const meRow = await repo.users.byId(me.id);
  if (!meRow) throw err(403, '当前账号不存在，请重新登录');
  if (auth.hashPassword(String(b.password), meRow.salt) !== meRow.hash) {
    throw err(403, '当前登录密码不正确');
  }

  running = true;
  try {
    // 4) 清除前统计（用于响应摘要与审计日志）
    const before = {};
    for (const t of BUSINESS_TABLES) {
      const rows = await db.queryRaw('SELECT COUNT(*) c FROM `' + t + '`');
      before[t] = Number((rows[0] && rows[0].c) || 0);
    }

    // 5) 一个事务内：清空业务数据 + 系统配置 + 重置序列 + 重建默认账号
    await db.tx(async (c) => {
      for (const t of BUSINESS_TABLES) {
        await c.exec('DELETE FROM `' + t + '`');
      }
      // settings 里除 secret 外的键全部删除（map / report / reportUnits 及将来新增的配置键）。
      // secret 不删：删了 store.js 的内存缓存不会立刻失效，改为在事务提交后重置（见下）。
      await c.exec('DELETE FROM `settings` WHERE `k` <> ?', ['secret']);
      // 业务主键序列回到全新状态
      await c.exec('UPDATE `seq` SET `val` = 0');
      for (const k of SEQ_KINDS) {
        await c.exec('INSERT IGNORE INTO `seq` (`kind`, `val`) VALUES (?, 0)', [k]);
      }
      await rebuildDefaultUsers(c);
    });

    const notes = [];

    // 6) 事务提交后的收尾（这些操作无法回滚，失败时只记录说明，不影响「已清除」的事实）
    try {
      await store.resetSecret();       // 旧令牌全部失效，无需重启服务
    } catch (e) {
      notes.push('签名盐值重置失败，建议重启服务：' + e.message);
    }
    try {
      fs.rmSync(store.IMAGES_DIR, { recursive: true, force: true });
    } catch (e) {
      notes.push('图片目录清理失败，请手动删除 data/images/：' + e.message);
    }
    try {
      mapcfg.clearCache();            // 清掉行政区划等进程内缓存，避免残留旧配置的结果
    } catch (e) {
      notes.push('地图缓存清理失败：' + e.message);
    }
    await orgcache.refresh();         // 单位已清空，权限判定与单位树必须刷新

    const summary = '已清除资产 ' + before.assets + ' 条、图片 ' + before.images
      + ' 条、单位 ' + before.units + ' 个、用户 ' + before.users
      + ' 个、日志 ' + before.logs + ' 条，系统已恢复为全新状态';

    // 7) 保留一条审计记录（清空日志之后写入，便于事后追溯谁在何时重置了系统）
    try {
      await store.log(me, '清除数据', '整库', summary + '；地图 KEY 与报告参数已重置');
    } catch (e) {
      notes.push('操作日志写入失败：' + e.message);
    }

    return {
      ok: true,
      summary,
      before,
      defaults: { username: 'admin', password: 'admin123' },
      loginRequired: true,
      notes,
    };
  } finally {
    running = false;
  }
}

module.exports = { CONFIRM_WORD, clearAll };
