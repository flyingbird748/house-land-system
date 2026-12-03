'use strict';
/**
 * 数据仓储层：所有 SQL 集中在这里，业务代码不再直接碰数据库。
 *
 * 设计原则
 *   · 入参一律是业务对象（camelCase），出参也是 camelCase，列名映射由 mysql.js 完成；
 *   · 所有动态值都走占位符 ?，杜绝拼接 SQL；
 *   · 排序字段走白名单，防止 order by 注入；
 *   · 单位表数据量小（几十条），允许整体缓存；资产表一律走 SQL 分页/聚合，不进内存。
 */

const db = require('./mysql.js');
const time = require('./time.js');
const schema = require('./schema.js');

/**
 * 延迟加载 org.js：org → orgcache → repo 存在循环依赖，
 * 若在模块顶层 require，orgcache 拿到的会是本模块尚未填充的 exports（空对象）。
 */
let _org = null;
function orgLib() {
  if (!_org) _org = require('./org.js');
  return _org;
}

/* ------------------------------ 列清单 ------------------------------ */

/** assets 表全部列（snake_case），写入时按此白名单取值 */
const ASSET_COLUMNS = [
  'id', 'unit_id', 'created_at', 'updated_at', 'created_by', 'updated_by',
  'row_no', 'unit', 'name', 'sys_name', 'use_unit', 'use_status', 'use_status_detail', 'asset_no',
  'category', 'purpose', 'structure', 'location',
  'has_title', 'title_type', 'title_no', 'multi_share_title', 'multi_share_title_no',
  'split_title', 'split_title_no',
  'area', 'office_area', 'per_capita_area', 'actual_staff', 'approved_staff', 'temp_staff',
  'original_value', 'use_date', 'acquire_date', 'age', 'overhauled', 'overhaul_date', 'overhaul_amount',
  'idle_long', 'idle_long_start', 'idle_stage', 'idle_stage_start',
  'rented_out', 'rent_party', 'rent_term', 'rent_income',
  'leased_in', 'lease_party', 'lease_term', 'lease_rent',
  'historical_issue', 'mixed_use', 'remark',
  'lng', 'lat', 'polygon', 'geo_address', 'geo_at', 'geo_by',
];

const UNIT_COLUMNS = ['id', 'name', 'short_name', 'code', 'parent', 'sort', 'created_at'];
const USER_COLUMNS = ['id', 'username', 'name', 'role', 'unit', 'unit_id', 'salt', 'hash', 'disabled', 'created_at', 'last_login_at'];
const IMAGE_COLUMNS = ['id', 'asset_id', 'name', 'label', 'file', 'mime', 'size', 'w', 'h', 'uploaded_at', 'uploaded_by'];
const LOG_COLUMNS = ['id', 'ts', 'user', 'username', 'unit', 'action', 'target', 'detail'];
const CHANGE_REQUEST_COLUMNS = [
  'id', 'asset_id', 'unit', 'asset_no', 'asset_name', 'action', 'changes', 'note', 'status',
  'applicant_id', 'applicant', 'approver_id', 'approver', 'reason', 'created_at', 'decided_at',
];
const CHANGE_FILE_COLUMNS = ['id', 'request_id', 'kind', 'name', 'file', 'mime', 'size', 'created_at'];

/**
 * 房龄动态口径（SQL 侧）：有取得日期就按当前日期算满整年房龄，与 time.ageFromDate 一致；
 * 取得日期为空时回退到存储的 age 列；未来日期用 GREATEST 归 0。
 * 列表/详情由 mysql.camelizeRow 用同一函数覆盖；这里负责筛选、排序、看板聚合，两处口径必须一致。
 */
const AGE_EXPR = 'GREATEST(COALESCE(TIMESTAMPDIFF(YEAR, `acquire_date`, CURDATE()), `age`), 0)';

/** 排序字段白名单：业务字段 -> 数据库列 */
const SORT_COLUMNS = {
  name: 'name', rowNo: 'row_no', area: 'area', officeArea: 'office_area',
  originalValue: 'original_value', age: AGE_EXPR, category: 'category',
  useStatus: 'use_status', unit: 'unit', updatedAt: 'updated_at',
  createdAt: 'created_at', actualStaff: 'actual_staff', sortNo: 'sort_no',
};

const AGG_FIELDS = {
  category: 'category', useStatus: 'use_status', unit: 'unit',
  useUnit: 'use_unit', purpose: 'purpose', titleType: 'title_type',
};

/* ------------------------------ 通用工具 ------------------------------ */

/** 当前时间的 DATETIME 串（服务器本地时间，见 time.js 的约定） */
function nowSql() {
  return time.nowSql();
}

/**
 * 写入前把「房龄」按「取得日期」重算一遍，让数据库里存的 age 也是正确值
 * （备份导出、直接查库、旧代码读 age 列都对得上）。
 * 读取时 mysql.camelizeRow 仍会按当天再算一次，跨年自动更新，两处不冲突。
 * 规则：仅当本次写入带了可解析的 acquireDate 才覆盖；没带（如只改别的字段）或
 * acquireDate 为空则保留原值兜底，避免误清历史房龄。
 */
function fillAutoAge(a) {
  if (!a || typeof a !== 'object') return a;
  if (Object.prototype.hasOwnProperty.call(a, 'acquireDate')) {
    const auto = time.ageFromDate(a.acquireDate);
    if (auto !== null) a.age = auto;
  }
  return a;
}

/** 把可见单位名集合转成 SQL 条件；null 表示不限制 */
function scopeClause(names, alias) {
  const a = alias ? `\`${alias}\`.` : '';
  if (!names) return { sql: '', params: [] };
  // 先展开再判空：unitScope 可能是 Set（org.visibleUnitNames）也可能是 Array，
  // 只判断 Array.length 会让空 Set 拼出 `IN ()` —— MySQL/MariaDB 都报语法错
  // （实测：单位表为空且服务未重启时 /api/options 直接 500）。
  const list = [...names];
  if (!list.length) return { sql: ' AND 1 = 0', params: [] }; // 未绑定单位的非管理员：看不见任何数据
  return { sql: ` AND ${a}\`unit\` IN (${list.map(() => '?').join(',')})`, params: list };
}

/**
 * 把前端查询参数翻译成 WHERE 条件
 * @param {URLSearchParams} q
 * @param {Set<string>|null} unitScope 可见单位名集合；null = 不限制
 */
function buildWhere(q, unitScope) {
  const where = [];
  const params = [];

  // 可见范围。同样先展开再判空，避免空集合拼出 `IN ()`
  if (unitScope) {
    const list = [...unitScope];
    if (!list.length) {
      where.push('1 = 0');
    } else {
      where.push(`\`unit\` IN (${list.map(() => '?').join(',')})`);
      params.push(...list);
    }
  }

  // 关键词：跨多个文本列
  const keyword = String(q.get('q') || '').trim();
  if (keyword) {
    const kw = `%${keyword}%`;
    where.push(`(\`name\` LIKE ? OR \`sys_name\` LIKE ? OR \`use_unit\` LIKE ? OR \`asset_no\` LIKE ?
      OR \`location\` LIKE ? OR \`title_no\` LIKE ? OR \`unit\` LIKE ? OR \`category\` LIKE ?
      OR \`use_status\` LIKE ? OR \`remark\` LIKE ?)`);
    params.push(kw, kw, kw, kw, kw, kw, kw, kw, kw, kw);
  }

  // 多选相等过滤
  const inList = (key) => {
    const raw = q.get(key);
    if (!raw) return null;
    return raw.split(',').map((s) => s.trim()).filter(Boolean);
  };
  const eq = (paramKey, column) => {
    const vals = inList(paramKey);
    if (!vals || !vals.length) return;
    where.push(`\`${column}\` IN (${vals.map(() => '?').join(',')})`);
    params.push(...vals);
  };
  eq('category', 'category');
  eq('useStatus', 'use_status');
  eq('hasTitle', 'has_title');
  eq('purpose', 'purpose');
  eq('historicalIssue', 'historical_issue');
  eq('mixedUse', 'mixed_use');

  // 单位过滤：默认「本单位 + 全部下级」汇总（点选上级单位时自动带上所有下级）；
  // unitMode=exact 时只匹配本单位自身（供需要精确口径的场合使用）。
  const unitVals = inList('unit');
  if (unitVals && unitVals.length) {
    const exact = String(q.get('unitMode') || '').trim() === 'exact';
    const names = new Set();
    unitVals.forEach((n) => {
      if (exact) names.add(n);
      else orgLib().namesOfName(n).forEach((x) => names.add(x));
    });
    const list = [...names];
    if (list.length) {
      where.push(`\`unit\` IN (${list.map(() => '?').join(',')})`);
      params.push(...list);
    } else {
      where.push('1 = 0'); // 单位名在单位树里已不存在
    }
  }

  // 地图标注：支持单选 yes/no，也支持逗号多选 yes,no（台账筛选同一字段可复选）
  const markedVals = inList('marked') || [];
  if (markedVals.length) {
    const parts = [];
    if (markedVals.indexOf('yes') >= 0) parts.push('(`lng` IS NOT NULL AND `lat` IS NOT NULL)');
    if (markedVals.indexOf('no') >= 0) parts.push('(`lng` IS NULL OR `lat` IS NULL)');
    if (parts.length) where.push('(' + parts.join(' OR ') + ')');
  }

  // 落图筛选：按 images 表是否已有该资产的图片记录判定（不检查磁盘文件是否还在）。
  const photoVals = inList('photo') || [];
  if (photoVals.length) {
    const parts = [];
    if (photoVals.indexOf('yes') >= 0) parts.push('EXISTS (SELECT 1 FROM `images` WHERE `asset_id` = `assets`.`id`)');
    if (photoVals.indexOf('no') >= 0) parts.push('NOT EXISTS (SELECT 1 FROM `images` WHERE `asset_id` = `assets`.`id`)');
    if (parts.length) where.push('(' + parts.join(' OR ') + ')');
  }

  if (q.get('idle') === 'yes') where.push("(`use_status` = '闲置')");
  if (q.get('rented') === 'yes') where.push("(`use_status` IN ('出租', '出借'))");
  // 租入/借入统一按「当前使用状态」判定（与导入模板的选项一致）；
  // 老台账里 use_status 留空、只填了「是否租入借入」的仍用旧字段兜底，避免历史数据筛选不到。
  if (q.get('leased') === 'yes') where.push("(`use_status` IN ('租入', '借入') OR `leased_in` IN ('是','租入','借入'))");
  if (q.get('overhauled') === 'yes') where.push("`overhauled` = '是'");

  // 数值区间
  const numParam = (k) => {
    const raw = q.get(k);
    if (raw === null || raw === '') return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n : null;
  };
  const range = (minKey, maxKey, column, expr) => {
    const min = numParam(minKey);
    const max = numParam(maxKey);
    const ref = expr ? column : `\`${column}\``;
    if (min !== null) { where.push(`${ref} >= ?`); params.push(min); }
    if (max !== null) { where.push(`${ref} <= ?`); params.push(max); }
  };
  range('areaMin', 'areaMax', 'area');
  range('valMin', 'valMax', 'original_value');
  range('ageMin', 'ageMax', AGE_EXPR, true);

  // 自定义筛选：af=<JSON>，与上面的常规条件按 AND 组合
  const af = buildAdvancedFilter(q.get('af'));
  if (af.sql) { where.push(af.sql); params.push(...af.params); }

  return { sql: where.length ? ' WHERE ' + where.join(' AND ') : '', params };
}

/**
 * 自定义筛选（高级筛选）解析器。
 *
 * 入参 JSON：{ rules: [ { field:'camelKey', op:'eq|ne|contains|...', value:'..', join:'AND|OR' }, ... ] }
 *  - field 必须是 schema.FIELDS 里的 key，且映射到真实 DB 列（白名单），否则忽略该条；
 *  - op 走运算符白名单，值一律用占位符 ?，字段名只从映射表取后加反引号 —— 杜绝注入；
 *  - join 是该规则与「上一条」的关系（AND/OR，默认 AND），可实现 A AND B OR C 组合；
 *  - 文本字段的 contains/notcontains 用 LIKE（% 包住，值仍走占位符）；
 *  - 数值字段的 gt/lt 等强制 Number，非法值忽略该条；
 *  - 最多 30 条规则，防止超长 URL / 构造超复杂查询。
 *
 * @param {string|null} raw
 * @returns {{sql:string, params:any[]}}
 */
function buildAdvancedFilter(raw) {
  const empty = { sql: '', params: [] };
  if (!raw) return empty;
  let data;
  try { data = JSON.parse(String(raw)); } catch (e) { return empty; }
  const rules = data && Array.isArray(data.rules) ? data.rules : [];
  if (!rules.length || rules.length > 30) return empty;

  const OPS = {
    eq: (c) => `${c} = ?`,
    ne: (c) => `${c} <> ?`,
    contains: (c) => `${c} LIKE ?`,
    notcontains: (c) => `${c} NOT LIKE ?`,
    gt: (c) => `${c} > ?`,
    gte: (c) => `${c} >= ?`,
    lt: (c) => `${c} < ?`,
    lte: (c) => `${c} <= ?`,
    isempty: (c) => `(${c} IS NULL OR ${c} = '')`,
    notempty: (c) => `(${c} IS NOT NULL AND ${c} <> '')`,
  };
  const NUMERIC_OPS = { gt: 1, gte: 1, lt: 1, lte: 1 };
  const NO_VALUE = { isempty: 1, notempty: 1 };

  const parts = [];
  const params = [];
  for (const r of rules) {
    if (!r || typeof r !== 'object') continue;
    const f = schema.FIELD_MAP && schema.FIELD_MAP.get(String(r.field || ''));
    if (!f) continue;                    // 字段不在白名单：忽略
    const col = db.snake ? db.snake(String(r.field)) : String(r.field).replace(/[A-Z]/g, (m) => '_' + m.toLowerCase());
    // 只允许真实列：用 ASSET_COLUMNS 白名单校验（age 用表达式）
    const op = String(r.op || 'eq');
    const fn = OPS[op];
    if (!fn) continue;                   // 运算符不在白名单：忽略
    let ref;
    if (String(r.field) === 'age') ref = AGE_EXPR;
    else if (ASSET_COLUMNS.indexOf(col) >= 0) ref = '`' + col + '`';
    else continue;                       // 非 assets 列：忽略

    let expr = fn(ref);
    if (NO_VALUE[op]) {
      // 无需值
    } else if (op === 'contains' || op === 'notcontains') {
      params.push('%' + String(r.value == null ? '' : r.value) + '%');
    } else if (NUMERIC_OPS[op] || (f.type === 'number')) {
      const n = Number(r.value);
      if (!Number.isFinite(n)) continue; // 数值条件非法值：忽略
      params.push(n);
    } else {
      if (r.value == null || r.value === '') continue;
      params.push(String(r.value));
    }

    if (!parts.length) {
      parts.push(expr);
    } else {
      const join = String(r.join || 'AND').toUpperCase() === 'OR' ? 'OR' : 'AND';
      parts.push(join + ' ' + expr);
    }
  }
  if (!parts.length) return empty;
  return { sql: '(' + parts.join(' ') + ')', params };
}

/**
 * 排序。opts.pinPending=true 时把「有待审批变更申请」的资产置于最前，
 * 其余记录仍按原排序规则；分页前生效，因此待审批项一定出现在第一页。
 */
function buildOrder(q, opts) {
  const pin = (opts && opts.pinPending)
    ? "(EXISTS (SELECT 1 FROM `change_requests` `cr` WHERE `cr`.`asset_id` = `assets`.`id` AND `cr`.`status` = 'pending')) DESC, "
    : '';
  const key = q.get('sort');
  const col = SORT_COLUMNS[key];
  if (!col) return ` ORDER BY ${pin}\`sort_no\` ASC`;
  const dir = q.get('order') === 'asc' ? 'ASC' : 'DESC';
  // 房龄是可执行表达式（含括号/函数），不能像普通列名那样加反引号
  const ref = /[()]/.test(col) ? col : `\`${col}\``;
  return ` ORDER BY ${pin}${ref} ${dir}, \`sort_no\` ASC`;
}

/* ------------------------------ 单位 ------------------------------ */

const units = {
  async list() {
    return db.query(`SELECT * FROM \`units\` ORDER BY \`sort\` ASC, \`name\` ASC`);
  },
  async byId(id) {
    const rows = await db.query('SELECT * FROM `units` WHERE `id` = ?', [id]);
    return rows[0] || null;
  },
  async byName(name) {
    const rows = await db.query('SELECT * FROM `units` WHERE `name` = ?', [name]);
    return rows[0] || null;
  },
  async existsName(name, excludeId) {
    const sql = excludeId
      ? 'SELECT COUNT(*) c FROM `units` WHERE `name` = ? AND `id` <> ?'
      : 'SELECT COUNT(*) c FROM `units` WHERE `name` = ?';
    const params = excludeId ? [name, excludeId] : [name];
    return (await db.scalar(sql, params, 'c')) > 0;
  },
  async count() {
    return db.scalar('SELECT COUNT(*) c FROM `units`', [], 'c');
  },
  async create(u) {
    const row = db.pickColumns(u, UNIT_COLUMNS, { table: 'units' });
    row.created_at = row.created_at || nowSql();
    const cols = Object.keys(row);
    await db.exec(
      `INSERT INTO \`units\` (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      cols.map((c) => row[c])
    );
    return u;
  },
  async update(id, patch, conn) {
    const row = db.pickColumns(patch, UNIT_COLUMNS.filter((c) => c !== 'id'), { table: 'units' });
    const cols = Object.keys(row).filter((c) => c in row);
    if (!cols.length) return 0;
    const sql = `UPDATE \`units\` SET ${cols.map((c) => '`' + c + '` = ?').join(',')} WHERE \`id\` = ?`;
    const params = [...cols.map((c) => row[c]), id];
    const r = conn ? await conn.exec(sql, params) : await db.exec(sql, params);
    return r.affectedRows;
  },
  async remove(id) {
    const r = await db.exec('DELETE FROM `units` WHERE `id` = ?', [id]);
    return r.affectedRows;
  },
  /** 各单位的资产条数（单位管理页显示用） */
  async assetCounts() {
    const rows = await db.queryRaw(
      'SELECT `unit`, COUNT(*) c FROM `assets` GROUP BY `unit`'
    );
    const map = {};
    for (const r of rows) map[String(r.unit || '')] = Number(r.c);
    return map;
  },
  /**
   * 单位改名：同步资产 / 用户里的「所属单位」。匹配口径：
   *   1) unit = oldName —— 正常历史数据，按旧全称精确命中；
   *   2) unit_id = unitId 且 unit <> newName —— 名称异写 / 简称 / 带空格的历史脏数据，
   *      只要单位 id 正确就一并纠正，避免「改了名但台账仍是旧称」。
   * 命中记录同时把 unit_id 补齐为 unitId（历史数据 unit_id 可能为空）。
   * @param {Object} [conn] 传入则复用该事务连接；不传则自行开启事务。
   * @returns {{assets:number, users:number}} 各表受影响行数
   */
  async renameCascade(oldName, newName, unitId, conn) {
    const run = async (c) => {
      const sentinel = unitId || '__no_unit_id__'; // unitId 为空时避免误命中 unit_id='' 的记录
      const ra = await c.exec(
        'UPDATE `assets` SET `unit` = ?, `unit_id` = ? WHERE `unit` = ? OR (`unit_id` = ? AND `unit` <> ?)',
        [newName, unitId || '', oldName, sentinel, newName]
      );
      const ru = await c.exec(
        'UPDATE `users` SET `unit` = ?, `unit_id` = ? WHERE `unit` = ? OR (`unit_id` = ? AND `unit` <> ?)',
        [newName, unitId || '', oldName, sentinel, newName]
      );
      return { assets: ra.affectedRows, users: ru.affectedRows };
    };
    if (conn) return run(conn);
    return db.tx(run);
  },
  /**
   * 单位改名 + 更新单位表本身，放在同一个事务里，
   * 杜绝「资产/用户已改名、单位表还是旧名」的中间状态。
   * @returns {{assets:number, users:number}}
   */
  async renameUnitFull(id, oldName, newName, unitId, patch) {
    return db.tx(async (c) => {
      const counts = await this.renameCascade(oldName, newName, unitId, c);
      await this.update(id, patch, c);
      return counts;
    });
  },
  /** 删除单位后清理用户的失效引用 */
  async clearRefs(unitId) {
    return db.exec('UPDATE `users` SET `unit` = \'\', `unit_id` = \'\' WHERE `unit_id` = ?', [unitId]);
  },
};

/* ------------------------------ 用户 ------------------------------ */

const users = {
  async list() {
    return db.query('SELECT * FROM `users` ORDER BY `created_at` ASC, `id` ASC');
  },
  async byId(id) {
    const rows = await db.query('SELECT * FROM `users` WHERE `id` = ?', [id]);
    return rows[0] || null;
  },
  async byUsername(username) {
    const rows = await db.query('SELECT * FROM `users` WHERE `username` = ?', [username]);
    return rows[0] || null;
  },
  async existsUsername(username) {
    return (await db.scalar('SELECT COUNT(*) c FROM `users` WHERE `username` = ?', [username], 'c')) > 0;
  },
  async count() {
    return db.scalar('SELECT COUNT(*) c FROM `users`', [], 'c');
  },
  async create(u) {
    const row = db.pickColumns(u, USER_COLUMNS, { table: 'users' });
    row.created_at = row.created_at || nowSql();
    const cols = Object.keys(row);
    await db.exec(
      `INSERT INTO \`users\` (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      cols.map((c) => row[c])
    );
    return u;
  },
  async update(id, patch) {
    const row = db.pickColumns(patch, USER_COLUMNS.filter((c) => c !== 'id'), { table: 'users' });
    const cols = Object.keys(row);
    if (!cols.length) return 0;
    const r = await db.exec(
      `UPDATE \`users\` SET ${cols.map((c) => '`' + c + '` = ?').join(',')} WHERE \`id\` = ?`,
      [...cols.map((c) => row[c]), id]
    );
    return r.affectedRows;
  },
  async remove(id) {
    const r = await db.exec('DELETE FROM `users` WHERE `id` = ?', [id]);
    return r.affectedRows;
  },
  async touchLogin(id) {
    return db.exec('UPDATE `users` SET `last_login_at` = ? WHERE `id` = ?', [nowSql(), id]);
  },
};

/* ------------------------------ 资产 ------------------------------ */

const assets = {
  async byId(id) {
    const rows = await db.query('SELECT * FROM `assets` WHERE `id` = ?', [id]);
    return rows[0] || null;
  },
  /**
   * 资产编号在「指定单位」内是否已存在（不同单位允许相同编号）。
   * unit 传 null / undefined 时退化为全局查询，仅用于兼容旧调用。
   */
  async existsAssetNo(assetNo, excludeId, unit) {
    let sql = 'SELECT COUNT(*) c FROM `assets` WHERE `asset_no` = ?';
    const params = [assetNo];
    if (unit !== undefined && unit !== null) { sql += ' AND `unit` = ?'; params.push(String(unit)); }
    if (excludeId) { sql += ' AND `id` <> ?'; params.push(excludeId); }
    return (await db.scalar(sql, params, 'c')) > 0;
  },
  async count() {
    return db.scalar('SELECT COUNT(*) c FROM `assets`', [], 'c');
  },

  /**
   * 列表：筛选 + 排序 + 分页全部在 SQL 里完成
   * @returns {Promise<{total:number, rows:Array, page:number, pageSize:number}>}
   */
  async search(q, unitScope) {
    const w = buildWhere(q, unitScope);
    const total = await db.scalar(`SELECT COUNT(*) c FROM \`assets\`${w.sql}`, w.params, 'c');

    const all = q.get('pageSize') === 'all';
    let page = 1;
    let pageSize = 20;
    let limitSql = '';
    const limitParams = [];
    if (!all) {
      const p = Number(q.get('page'));
      const s = Number(q.get('pageSize'));
      page = Number.isFinite(p) && p >= 1 ? Math.floor(p) : 1;
      pageSize = Number.isFinite(s) && s >= 1 ? Math.min(500, Math.floor(s)) : 20;
      limitSql = ' LIMIT ? OFFSET ?';
      limitParams.push(pageSize, (page - 1) * pageSize);
    }

    const rows = await db.query(
      `SELECT * FROM \`assets\`${w.sql}${buildOrder(q, { pinPending: true })}${limitSql}`,
      [...w.params, ...limitParams]
    );
    return { total: Number(total) || 0, rows, page, pageSize: all ? Number(total) || 0 : pageSize };
  },

  /** 不分页取全部（导出、报告、统计用） */
  async listAll(q, unitScope) {
    const w = buildWhere(q, unitScope);
    return db.query(`SELECT * FROM \`assets\`${w.sql} ORDER BY \`sort_no\` ASC`, w.params);
  },

  /** 按 id 批量取（导出勾选行） */
  async byIds(ids) {
    if (!ids || !ids.length) return [];
    return db.query(
      `SELECT * FROM \`assets\` WHERE \`id\` IN (${ids.map(() => '?').join(',')}) ORDER BY \`sort_no\` ASC`,
      ids
    );
  },

  /** 只要 id 列表（批量取图片时用，避免把整行读出来） */
  async listIds(q, unitScope) {
    const w = buildWhere(q, unitScope);
    const rows = await db.queryRaw(`SELECT \`id\` FROM \`assets\`${w.sql} ORDER BY \`sort_no\` ASC`, w.params);
    return rows.map((r) => r.id);
  },

  async create(a) {
    fillAutoAge(a);
    const row = db.pickColumns(a, ASSET_COLUMNS, { table: 'assets' });
    row.created_at = row.created_at ? String(row.created_at).slice(0, 19).replace('T', ' ') : nowSql();
    row.updated_at = row.updated_at ? String(row.updated_at).slice(0, 19).replace('T', ' ') : row.created_at;
    const cols = Object.keys(row);
    await db.exec(
      `INSERT INTO \`assets\` (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      cols.map((c) => row[c])
    );
    return a;
  },

  async update(id, patch) {
    fillAutoAge(patch);
    const row = db.pickColumns(patch, ASSET_COLUMNS.filter((c) => c !== 'id' && c !== 'sort_no'), { table: 'assets' });
    const cols = Object.keys(row);
    if (!cols.length) return 0;
    const r = await db.exec(
      `UPDATE \`assets\` SET ${cols.map((c) => '`' + c + '` = ?').join(',')} WHERE \`id\` = ?`,
      [...cols.map((c) => row[c]), id]
    );
    return r.affectedRows;
  },

  async remove(id) {
    const r = await db.exec('DELETE FROM `assets` WHERE `id` = ?', [id]);
    return r.affectedRows;
  },

  /** 批量删除（权限过滤由调用方完成，这里只删给定 id） */
  async removeIds(ids) {
    if (!ids || !ids.length) return 0;
    const r = await db.exec(
      `DELETE FROM \`assets\` WHERE \`id\` IN (${ids.map(() => '?').join(',')})`,
      ids
    );
    return r.affectedRows;
  },

  /** 删除某可见范围内的全部资产（导入时「清空后导入」用） */
  async removeByUnits(unitNames) {
    if (!unitNames) {
      const r = await db.exec('DELETE FROM `assets`');
      return r.affectedRows;
    }
    if (!unitNames.length) return 0;
    const r = await db.exec(
      `DELETE FROM \`assets\` WHERE \`unit\` IN (${unitNames.map(() => '?').join(',')})`,
      [...unitNames]
    );
    return r.affectedRows;
  },

  /** 按资产编号取一批（导入 upsert 用）；同编号可能分属多个单位，调用方须按「单位+编号」区分 */
  async byAssetNos(nos) {
    if (!nos || !nos.length) return [];
    return db.query(
      `SELECT * FROM \`assets\` WHERE \`asset_no\` IN (${nos.map(() => '?').join(',')})`,
      nos
    );
  },

  /** 统计看板：一次性聚合出所有主指标 */
  async stats(q, unitScope) {
    const w = buildWhere(q, unitScope);
    const row = await db.queryRaw(
      `SELECT
         COUNT(*) total,
         COALESCE(SUM(\`area\`), 0) total_area,
         COALESCE(SUM(\`office_area\`), 0) total_office_area,
         COALESCE(SUM(\`original_value\`), 0) total_value,
         COALESCE(SUM(\`actual_staff\`), 0) total_staff,
         COALESCE(SUM(\`rent_income\`), 0) rent_income,
         COALESCE(SUM(\`lease_rent\`), 0) lease_rent,
         SUM(CASE WHEN \`has_title\` IN ('有产权', '是', '有') THEN 1 ELSE 0 END) titled,
         SUM(CASE WHEN \`has_title\` IN ('无产权', '否', '无') THEN 1 ELSE 0 END) untitled,
         SUM(CASE WHEN \`use_status\` = '闲置' THEN 1 ELSE 0 END) idle_count,
         SUM(CASE WHEN \`use_status\` IN ('出租', '出借') THEN 1 ELSE 0 END) rent_count,
         SUM(CASE WHEN \`use_status\` IN ('租入', '借入') OR \`leased_in\` IN ('是','租入','借入') THEN 1 ELSE 0 END) lease_count,
         SUM(CASE WHEN \`overhauled\` = '是' THEN 1 ELSE 0 END) overhauled,
         SUM(CASE WHEN \`lng\` IS NOT NULL AND \`lat\` IS NOT NULL THEN 1 ELSE 0 END) geo_marked,
         SUM(CASE WHEN ${AGE_EXPR} >= 0 AND ${AGE_EXPR} <= 5 THEN 1 ELSE 0 END) age_0_5,
         SUM(CASE WHEN ${AGE_EXPR} >= 6 AND ${AGE_EXPR} <= 10 THEN 1 ELSE 0 END) age_6_10,
         SUM(CASE WHEN ${AGE_EXPR} >= 11 AND ${AGE_EXPR} <= 20 THEN 1 ELSE 0 END) age_11_20,
         SUM(CASE WHEN ${AGE_EXPR} >= 21 AND ${AGE_EXPR} <= 30 THEN 1 ELSE 0 END) age_21_30,
         SUM(CASE WHEN ${AGE_EXPR} >= 31 THEN 1 ELSE 0 END) age_31_plus
       FROM \`assets\`${w.sql}`,
      w.params
    );
    const r = row[0] || {};
    const n = (v) => Number(v) || 0;
    const round2 = (v) => Math.round(Number(v || 0) * 100) / 100;

    const total = n(r.total);
    return {
      total,
      totalArea: round2(r.total_area),
      totalOfficeArea: round2(r.total_office_area),
      totalValue: round2(r.total_value),
      totalStaff: n(r.total_staff),
      titled: n(r.titled),
      untitled: n(r.untitled),
      idleCount: n(r.idle_count),
      rentCount: n(r.rent_count),
      leaseCount: n(r.lease_count),
      rentIncome: round2(r.rent_income),
      leaseRent: round2(r.lease_rent),
      overhauled: n(r.overhauled),
      geoMarked: n(r.geo_marked),
      geoUnmarked: total - n(r.geo_marked),
      byAge: [
        { name: '5年以内', count: n(r.age_0_5) },
        { name: '6-10年', count: n(r.age_6_10) },
        { name: '11-20年', count: n(r.age_11_20) },
        { name: '21-30年', count: n(r.age_21_30) },
        { name: '30年以上', count: n(r.age_31_plus) },
      ],
    };
  },

  /** 分组统计：SELECT 字段, COUNT(*), SUM(面积), SUM(原值) ... GROUP BY 字段 */
  async groupBy(field, q, unitScope, limit) {
    const col = AGG_FIELDS[field];
    if (!col) return [];
    const w = buildWhere(q, unitScope);
    const rows = await db.queryRaw(
      `SELECT COALESCE(NULLIF(\`${col}\`, ''), '未填写') g, COUNT(*) c,
              COALESCE(SUM(\`area\`), 0) a, COALESCE(SUM(\`original_value\`), 0) v
       FROM \`assets\`${w.sql}
       GROUP BY g
       ORDER BY c DESC, a DESC
       ${limit ? 'LIMIT ?' : ''}`,
      limit ? [...w.params, limit] : w.params
    );
    return rows.map((r) => ({
      name: String(r.g),
      count: Number(r.c) || 0,
      area: Math.round(Number(r.a || 0) * 100) / 100,
      value: Math.round(Number(r.v || 0) * 100) / 100,
    }));
  },

  /** 取某字段的全部取值（枚举选项里的「数据中已出现的值」） */
  /**
   * 台账筛选下拉的实时候选值：只取「台账里真实出现过」的值。
   * 按当前可见范围 + 左侧单位树选择过滤；不按其它筛选条件联动，
   * 避免选了某个分类后其它下拉的选项互相收缩、找不到想切的值。
   */
  async filterOptions(q, unitScope) {
    const sub = new URLSearchParams();
    const unitVals = q.get('unit');
    if (unitVals) sub.set('unit', unitVals);
    const w = buildWhere(sub, unitScope);
    const fields = [
      ['category', 'category'], ['useStatus', 'use_status'], ['hasTitle', 'has_title'],
      ['historicalIssue', 'historical_issue'], ['mixedUse', 'mixed_use'], ['unit', 'unit'],
    ];
    const treeOrder = orgLib().treeRows(null).map((u) => u.name);
    const out = {};
    for (const [key, col] of fields) {
      const glue = w.sql ? ' AND ' : ' WHERE ';
      const rows = await db.queryRaw(
        `SELECT TRIM(\`${col}\`) v, COUNT(*) n FROM \`assets\`${w.sql}${glue}TRIM(\`${col}\`) <> '' GROUP BY v ORDER BY n DESC, v ASC`,
        w.params
      );
      // 枚举字段按业务顺序（是/否等）优先，其余按出现频次；单位按单位树顺序
      const order = key === 'unit' ? treeOrder : (((schema.FIELD_MAP.get(key) || {}).options) || []);
      const vals = rows.map((r) => ({ v: String(r.v), n: Number(r.n) || 0 }));
      vals.sort((a, b) => {
        const ia = order.indexOf(a.v); const ib = order.indexOf(b.v);
        if (ia >= 0 && ib >= 0) return ia - ib;
        if (ia >= 0) return -1;
        if (ib >= 0) return 1;
        return b.n - a.n || a.v.localeCompare(b.v, 'zh-CN');
      });
      out[key] = vals.map((x) => x.v);
    }
    return out;
  },

  async distinct(field, unitScope) {
    const col = db.snake(field);
    const s = scopeClause(unitScope);
    const rows = await db.queryRaw(
      `SELECT DISTINCT \`${col}\` v FROM \`assets\` WHERE \`${col}\` IS NOT NULL AND \`${col}\` <> ''${s.sql.replace(/^ AND /, ' AND ')} ORDER BY v`,
      s.params
    );
    return rows.map((r) => String(r.v));
  },

  /** 最近更新的若干条（看板「最近更新」） */
  async recent(q, unitScope, limit) {
    const w = buildWhere(q, unitScope);
    return db.query(
      `SELECT \`id\`, \`name\`, \`unit\`, \`updated_at\`, \`updated_by\` FROM \`assets\`${w.sql}
       ORDER BY \`updated_at\` DESC LIMIT ?`,
      [...w.params, limit || 8]
    );
  },

  /** 区域分布：取经纬度 + 面积，由 server/lib/district.js 按本地边界判定区县 */
  async districtRows(q, unitScope) {
    const w = buildWhere(q, unitScope);
    return db.queryRaw(
      `SELECT \`location\`, \`name\`, \`area\`, \`lng\`, \`lat\` FROM \`assets\`${w.sql}`,
      w.params
    );
  },
};

/* ------------------------------ 图片 ------------------------------ */

const images = {
  async ofAsset(assetId) {
    return db.query('SELECT * FROM `images` WHERE `asset_id` = ? ORDER BY `uploaded_at` ASC, `id` ASC', [assetId]);
  },
  async byId(assetId, imageId) {
    const rows = await db.query('SELECT * FROM `images` WHERE `asset_id` = ? AND `id` = ?', [assetId, imageId]);
    return rows[0] || null;
  },
  async add(rec) {
    const row = db.pickColumns(rec, IMAGE_COLUMNS, { table: 'images' });
    row.uploaded_at = row.uploaded_at ? String(row.uploaded_at).slice(0, 19).replace('T', ' ') : nowSql();
    const cols = Object.keys(row);
    await db.exec(
      `INSERT INTO \`images\` (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      cols.map((c) => row[c])
    );
    return rec;
  },
  async setLabel(assetId, imageId, label) {
    const r = await db.exec('UPDATE `images` SET `label` = ? WHERE `asset_id` = ? AND `id` = ?', [label, assetId, imageId]);
    return r.affectedRows;
  },
  async remove(assetId, imageId) {
    const r = await db.exec('DELETE FROM `images` WHERE `asset_id` = ? AND `id` = ?', [assetId, imageId]);
    return r.affectedRows;
  },
  async removeByAsset(assetId) {
    const r = await db.exec('DELETE FROM `images` WHERE `asset_id` = ?', [assetId]);
    return r.affectedRows;
  },
  /** 批量删除多条资产的图片（恢复「覆盖」模式清空用；磁盘文件不动） */
  async removeByAssets(assetIds) {
    if (!assetIds || !assetIds.length) return 0;
    const r = await db.exec(
      `DELETE FROM \`images\` WHERE \`asset_id\` IN (${assetIds.map(() => '?').join(',')})`,
      assetIds
    );
    return r.affectedRows;
  },
  /** 批量取多条资产的图片（地图/预览页一次拉齐） */
  async groupByAssetIds(assetIds) {
    if (!assetIds || !assetIds.length) return {};
    const rows = await db.query(
      `SELECT * FROM \`images\` WHERE \`asset_id\` IN (${assetIds.map(() => '?').join(',')}) ORDER BY \`uploaded_at\` ASC, \`id\` ASC`,
      assetIds
    );
    const map = {};
    for (const r of rows) {
      if (!map[r.assetId]) map[r.assetId] = [];
      map[r.assetId].push(r);
    }
    return map;
  },
};

/* ------------------------------ 日志 ------------------------------ */

const logs = {
  async add(rec) {
    const row = db.pickColumns(rec, LOG_COLUMNS, { table: 'logs' });
    row.ts = row.ts ? String(row.ts).slice(0, 19).replace('T', ' ') : nowSql();
    const cols = Object.keys(row);
    await db.exec(
      `INSERT INTO \`logs\` (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      cols.map((c) => row[c])
    );
  },
  /** 取最近 limit 条（倒序）；传 unitNames 时只取这些单位的操作记录 */
  async list(limit, unitNames) {
    const n = Math.min(2000, Math.max(1, Number(limit) || 200));
    if (unitNames) {
      const list = [...unitNames]; // Set / Array 统一展开，空集合不能拼 IN ()
      if (!list.length) return [];
      return db.query(
        `SELECT * FROM \`logs\` WHERE \`unit\` IN (${list.map(() => '?').join(',')})
         ORDER BY \`ts\` DESC, \`id\` DESC LIMIT ?`,
        [...list, n]
      );
    }
    return db.query('SELECT * FROM `logs` ORDER BY `ts` DESC, `id` DESC LIMIT ?', [n]);
  },
  async trim(keep) {
    const n = Number(keep) || 5000;
    const total = await db.scalar('SELECT COUNT(*) c FROM `logs`', [], 'c');
    if (total <= n) return 0;
    // 保留最近 n 条：按时间倒序取第 n 条的时间戳，删掉更早的
    const rows = await db.queryRaw('SELECT `ts` FROM `logs` ORDER BY `ts` DESC LIMIT 1 OFFSET ?', [n]);
    if (!rows.length) return 0;
    const r = await db.exec('DELETE FROM `logs` WHERE `ts` < ?', [rows[0].ts]);
    return r.affectedRows;
  },
};

/* ------------------------------ 系统设置（KV） ------------------------------ */

const settings = {
  async get(k, fallback) {
    const rows = await db.query('SELECT `v` FROM `settings` WHERE `k` = ?', [k]);
    if (!rows.length) return fallback === undefined ? null : fallback;
    const raw = rows[0].v;
    if (raw == null || raw === '') return fallback === undefined ? null : fallback;
    try {
      return JSON.parse(raw);
    } catch (e) {
      return fallback === undefined ? null : fallback;
    }
  },
  async set(k, v) {
    await db.exec(
      'INSERT INTO `settings` (`k`, `v`, `updated_at`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `v` = VALUES(`v`), `updated_at` = VALUES(`updated_at`)',
      [k, JSON.stringify(v === undefined ? null : v), nowSql()]
    );
    return v;
  },
};

/* ------------------------------ 资产变更审批 ------------------------------ */

const changeRequests = {
  async byId(id) {
    const rows = await db.query('SELECT * FROM `change_requests` WHERE `id` = ?', [id]);
    return rows[0] || null;
  },
  async pendingByAsset(assetId) {
    return db.query(
      "SELECT * FROM `change_requests` WHERE `asset_id` = ? AND `status` = 'pending' ORDER BY `created_at` DESC",
      [assetId]
    );
  },
  async pendingByAssets(ids) {
    const list = [...new Set((ids || []).filter(Boolean).map(String))];
    if (!list.length) return [];
    return db.query(
      `SELECT * FROM \`change_requests\` WHERE \`asset_id\` IN (${list.map(() => '?').join(',')}) AND \`status\` = 'pending'`,
      list
    );
  },
  /** 待审批优先；units=null 不限制，[] 表示可见范围为空 */
  async list(units, status, limit) {
    if (Array.isArray(units) && !units.length) return [];
    const where = [];
    const params = [];
    if (units) {
      where.push(`\`unit\` IN (${units.map(() => '?').join(',')})`);
      params.push(...units);
    }
    if (status) { where.push('`status` = ?'); params.push(status); }
    const n = Number(limit);
    const lim = Number.isFinite(n) && n > 0 ? Math.min(1000, Math.floor(n)) : 400;
    return db.query(
      `SELECT * FROM \`change_requests\`${where.length ? ' WHERE ' + where.join(' AND ') : ''}`
      + ` ORDER BY (\`status\` = 'pending') DESC, \`created_at\` DESC LIMIT ${lim}`,
      params
    );
  },
  async counts(units) {
    if (Array.isArray(units) && !units.length) return { pending: 0, approved: 0, rejected: 0 };
    const where = [];
    const params = [];
    if (units) {
      where.push(`\`unit\` IN (${units.map(() => '?').join(',')})`);
      params.push(...units);
    }
    const rows = await db.query(
      `SELECT \`status\`, COUNT(*) c FROM \`change_requests\`${where.length ? ' WHERE ' + where.join(' AND ') : ''} GROUP BY \`status\``,
      params
    );
    const out = { pending: 0, approved: 0, rejected: 0 };
    rows.forEach((r) => { out[r.status] = Number(r.c) || 0; });
    return out;
  },
  async create(r) {
    const row = db.pickColumns(r, CHANGE_REQUEST_COLUMNS, { table: 'change_requests' });
    const cols = Object.keys(row);
    await db.exec(
      `INSERT INTO \`change_requests\` (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
      cols.map((c) => row[c])
    );
    return r;
  },
  async decide(id, patch) {
    const row = db.pickColumns(patch, CHANGE_REQUEST_COLUMNS.filter((c) => c !== 'id'), { table: 'change_requests' });
    const cols = Object.keys(row);
    if (!cols.length) return 0;
    const r = await db.exec(
      `UPDATE \`change_requests\` SET ${cols.map((c) => '`' + c + '` = ?').join(',')} WHERE \`id\` = ?`,
      [...cols.map((c) => row[c]), id]
    );
    return r.affectedRows;
  },
};

const changeFiles = {
  async ofRequest(requestId) {
    return db.query('SELECT * FROM `change_request_files` WHERE `request_id` = ? ORDER BY `created_at` ASC', [requestId]);
  },
  async ofRequests(ids) {
    const list = [...new Set((ids || []).filter(Boolean).map(String))];
    if (!list.length) return {};
    const rows = await db.query(
      `SELECT * FROM \`change_request_files\` WHERE \`request_id\` IN (${list.map(() => '?').join(',')}) ORDER BY \`created_at\` ASC`,
      list
    );
    const map = {};
    rows.forEach((f) => { (map[f.requestId] = map[f.requestId] || []).push(f); });
    return map;
  },
  async byId(requestId, fileId) {
    const rows = await db.query(
      'SELECT * FROM `change_request_files` WHERE `request_id` = ? AND `id` = ?',
      [requestId, fileId]
    );
    return rows[0] || null;
  },
  async addMany(requestId, files) {
    for (const f of files) {
      const row = db.pickColumns(Object.assign({}, f, { requestId }), CHANGE_FILE_COLUMNS, { table: 'change_request_files' });
      const cols = Object.keys(row);
      await db.exec(
        `INSERT INTO \`change_request_files\` (${cols.map((c) => '`' + c + '`').join(',')}) VALUES (${cols.map(() => '?').join(',')})`,
        cols.map((c) => row[c])
      );
    }
  },
};

/* ------------------------------ 序列（业务主键） ------------------------------ */

const seq = {
  /**
   * 取下一个业务主键序号：**单条原子 UPDATE**，直接读该语句回传的 insertId。
   *
   * 旧实现的并发缺陷（2026-11-08 用 60 并发压测复现）：
   *   exec / queryRaw 每次都从连接池取连接，而 LAST_INSERT_ID() 是「连接级」
   *   变量，第三条 SELECT 常常落在另一条连接上，于是多个请求拿到同一个序号，
   *   生成相同的 log_/asset_ 主键 → 并发登录 23% 失败、并发新增 48% 失败。
   * 现在改成 `UPDATE ... LAST_INSERT_ID(val+1)`：MySQL / MariaDB 会在**同一条
   * 语句**的 OkPacket 里回传 last_insert_id，mysql2 暴露为 insertId，天然原子、
   * 无需事务（事务版实测会 86% 死锁）、也不会有跨连接问题。
   * 实测修复后 60 并发登录 / 新增资产 0 错误，60 个 ID 全部唯一。
   */
  async next(kind) {
    await db.exec('INSERT IGNORE INTO `seq` (`kind`, `val`) VALUES (?, 0)', [kind]);
    const r = await db.exec('UPDATE `seq` SET `val` = LAST_INSERT_ID(`val` + 1) WHERE `kind` = ?', [kind]);
    return Number(r.insertId) || 1;
  },
};

module.exports = {
  units, users, assets, images, logs, settings, seq, changeRequests, changeFiles,
  buildWhere, buildOrder, scopeClause, buildAdvancedFilter,
  ASSET_COLUMNS, SORT_COLUMNS, nowSql,
};
