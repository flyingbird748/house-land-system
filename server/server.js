'use strict';
/**
 * 房产土地信息管理系统 —— 后端服务
 * 零第三方依赖，仅使用 Node 内置模块。
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { URL } = require('url');

const store = require('./lib/store.js');
const auth = require('./lib/auth.js');
const org = require('./lib/org.js');
const schema = require('./lib/schema.js');
const mapcfg = require('./lib/mapconfig.js');
const offlinemap = require('./lib/offlinemap.js');
const district = require('./lib/district.js');
const reportcfg = require('./lib/reportcfg.js');
const backup = require('./lib/backup.js');
const cleardata = require('./lib/clear.js');
const report = require('./lib/report.js');
const quality = require('./lib/quality.js');
const approval = require('./lib/approval.js');
const images = require('./lib/images.js');
const loginbg = require('./lib/loginbg.js');
const time = require('./lib/time.js');
const repo = require('./lib/repo.js');
const orgcache = require('./lib/orgcache.js');
const mysqldb = require('./lib/mysql.js');
const { parseXlsx, parseExcel } = require('./lib/xlsx.js');
const { buildXlsx, buildCsv } = require('./lib/xlsx-writer.js');
const { writeZip } = require('./lib/zip-stream.js');
const batchadmin = require('./lib/batchadmin.js');

const PORT = Number(process.env.PORT || 8789);
const HOST = process.env.HOST || '127.0.0.1';
const ROOT = path.join(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'web');

/**
 * 启动引导。MySQL 版不再把整个库读进内存，启动时只做三件事：
 *   1. 载入（或生成）签名盐值，供登录令牌使用；
 *   2. 载入单位缓存，供权限判断与单位树使用；
 *   3. 空库时补齐默认账号。
 */
async function bootstrap() {
  await store.initSecret();
  // 启动时幂等补齐新增列：覆盖 Windows 启动脚本 / UOS systemd / 麒麟 / Docker 等所有部署方式，
  // 老库升级只覆盖程序文件、重启服务即可自动补列，不依赖额外的初始化步骤。
  // 必须与 tools/ensure-columns.js 的 NEW_COLUMNS 保持一致（新增列时两处都要加）。
  // 逐列检查、逐列补；单列失败仅告警，不让整个启动流程中断。
  const BOOT_COLUMNS = [
    ['historical_issue', "VARCHAR(8) NOT NULL DEFAULT '' COMMENT '是否历史遗留问题（是/否）'"],
    ['use_status_detail', "VARCHAR(200) NOT NULL DEFAULT '' COMMENT '详细使用状态'"],
    ['mixed_use', "VARCHAR(16) NOT NULL DEFAULT '' COMMENT '是否混合使用（是/否）'"],
    ['idle_long_start', "VARCHAR(64) NOT NULL DEFAULT '' COMMENT '长期闲置起始时间'"],
    ['idle_stage_start', "VARCHAR(64) NOT NULL DEFAULT '' COMMENT '阶段性闲置起始时间'"],
    ['rent_party', "VARCHAR(200) NOT NULL DEFAULT '' COMMENT '出租出借单位（个人）'"],
    ['lease_party', "VARCHAR(200) NOT NULL DEFAULT '' COMMENT '租入借入单位（个人）'"],
  ];
  try {
    const tbl = await mysqldb.queryRaw(
      "SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'assets' LIMIT 1"
    );
    if (tbl && tbl.length) {
      for (const [col, ddl] of BOOT_COLUMNS) {
        try {
          const has = await mysqldb.queryRaw(
            "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() "
            + "AND TABLE_NAME = 'assets' AND COLUMN_NAME = ? LIMIT 1", [col]
          );
          if (!has || !has.length) {
            await mysqldb.exec("ALTER TABLE `assets` ADD COLUMN `" + col + "` " + ddl);
            console.log('[数据库] 已补齐 assets.' + col + ' 列');
          }
        } catch (ce) {
          console.warn('[数据库] 补列 ' + col + ' 失败（不影响启动）：' + (ce && ce.message ? ce.message : ce));
        }
      }
    }
  } catch (e) {
    console.warn('[数据库] 列检查失败（不影响启动，可手动执行 node tools/ensure-columns.js）：'
      + (e && e.message ? e.message : e));
  }
  // 审批模块的两张表也在这里幂等建好：老库通过增量包升级只覆盖文件 + 重启，
  // 不会执行 init-db.js，缺表会让「数据变化」模块和提交申请直接 500。
  try {
    await approval.ensureTables();
  } catch (e) {
    console.warn('[数据库] 审批表初始化失败（不影响启动，但数据变化模块不可用）：'
      + (e && e.message ? e.message : e));
  }
  await mysqldb.loadLimits();   // 字段长度上限（写入前截断超长文本，避免 Data too long 直接 500）
  await orgcache.refresh();
  await auth.ensureDefaultUsers();
  await auth.ensureUnitAdminDemo(); // 已存在的系统补一个单位管理员示例账号
  await auth.ensureUnitBound();     // 历史账号补齐所属单位（未绑定的非管理员会看不到任何数据）
  await orgcache.refresh();         // 账号绑定情况可能变化，再刷一次
}

/* ------------------------------ HTTP 工具 ------------------------------ */

function sendJson(res, code, data) {
  const body = Buffer.from(JSON.stringify(data), 'utf8');
  const head = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  };
  // 局域网/弱网优化：大 JSON（如地图页一次取 1600+ 条资产）压缩后传输，
  // 通常能降到原来的 1/5 ~ 1/10；小响应不压，避免得不偿失。
  const req0 = res.req;
  const ae = String((req0 && req0.headers && req0.headers['accept-encoding']) || '');
  if (body.length >= 1024 && /\bgzip\b/.test(ae)) {
    const gz = zlib.gzipSync(body, { level: 6 });
    head['Content-Encoding'] = 'gzip';
    head['Content-Length'] = gz.length;
    head['Vary'] = 'Accept-Encoding';
    res.writeHead(code, head);
    res.end(gz);
    return;
  }
  head['Content-Length'] = body.length;
  res.writeHead(code, head);
  res.end(body);
}

const ok = (res, data) => sendJson(res, 200, data || { ok: true });
const fail = (res, code, msg, extra) => sendJson(res, code, Object.assign({ error: msg }, extra || {}));

function readBody(req, limit = 64 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendFile(res, file, type) {
  fs.readFile(file, (err, buf) => {
    if (err) { fail(res, 404, '文件不存在'); return; }
    // 内容指纹 ETag：局域网重复打开页面时返回 304，不再重传整份 index.html。
    const etag = '"' + buf.length.toString(16) + '-' + crypto.createHash('md5').update(buf).digest('hex').slice(0, 12) + '"';
    const isHtml = /\.html?$/i.test(file);
    const head = {
      'Content-Type': type || 'application/octet-stream',
      // HTML 每次校验（no-cache），其余静态资源长期缓存；内容一变 ETag 也变。
      'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=86400',
      'ETag': etag,
      'Access-Control-Allow-Origin': '*',
    };
    const req0 = res.req;
    const inm = String((req0 && req0.headers && req0.headers['if-none-match']) || '');
    if (inm === etag) { res.writeHead(304, head); res.end(); return; }
    head['Content-Length'] = buf.length;
    res.writeHead(200, head);
    res.end(buf);
  });
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

/* ------------------------------ 查询与统计工具 ------------------------------ */

function num(v) { return typeof v === 'number' && Number.isFinite(v) ? v : 0; }


/** 无权限修改资产时的统一提示（区分「越权单位」与「下级单位只读」） */
function writeDenyMsg(me, asset) {
  if (org.isSysAdmin(me)) return '无权操作该数据';
  return org.canRead(me, asset)
    ? '下级单位数据为只读，只能查看，不能修改'
    : '无权操作其他单位的数据';
}




function districtOf(a) {
  const s = String(a.location || a.name || '');
  const m = s.match(/([一-龥]{2,6}(?:区|县|市))/);
  return m ? m[1] : '未识别';
}

/* ------------------------------ 导入缓存 ------------------------------ */

const importCache = new Map();
const IMPORT_TTL = 30 * 60 * 1000;
/* Excel 导入进度：按 token 保存阶段/计数，前端提交后轮询 /api/import/progress。
 * 只留最近若干条并最终由前端取走；不写库、不持久化。 */
const importProgress = new Map();
const importSetProgress = (token, phase, done, total, label) => {
  if (!token) return;
  importProgress.set(String(token), { phase, done, total, label: label || '', ts: Date.now() });
  if (importProgress.size > 40) {
    const oldest = [...importProgress.entries()].sort((a, b2) => a[1].ts - b2[1].ts)[0];
    if (oldest) importProgress.delete(oldest[0]);
  }
};

function detectHeaderRow(rows) {
  let best = -1, bestScore = 0;
  const scan = Math.min(30, rows.length);
  for (let i = 0; i < scan; i++) {
    const score = rows[i].filter((c) => c != null && schema.matchField(c)).length;
    if (score > bestScore) { bestScore = score; best = i; }
  }
  return bestScore >= 3 ? best : -1;
}

/** 说明行 / 小计行的首列特征词 */
const ROW_MARKERS = /^(序号|行次|编号|次序|填表说明|填写说明|说明|备注|注[:：]?|合计|总计|小计|合\s*计)/;

/** 从工作表矩阵中抽取记录 */
function extractRecords(rows, headerRowIndex, colMap) {
  const records = [];
  const skipped = [];
  for (let i = headerRowIndex + 1; i < rows.length; i++) {
    const r = rows[i];
    if (!r) continue;
    if (r.every((v) => v === null || v === undefined || v === '')) continue;

    const first = r[0] == null ? '' : String(r[0]).trim();
    if (first && ROW_MARKERS.test(first)) {
      skipped.push({ row: i + 1, reason: '说明行/序号行', sample: first.slice(0, 20) });
      continue;
    }

    const obj = {};
    colMap.forEach((k, ci) => { if (k) obj[k] = schema.coerce(k, r[ci]); });
    if (!obj.name && !obj.sysName && !obj.assetNo) {
      skipped.push({ row: i + 1, reason: '资产名称/编号均为空', sample: String(r[1] || '').slice(0, 20) });
      continue;
    }
    obj._row = i + 1;
    records.push(obj);
  }
  return { records, skipped };
}

/* ------------------------------ 资产读写 ------------------------------ */

function sanitizeAsset(input, base) {
  const out = base || {};
  for (const f of schema.FIELDS) {
    if (f.key === 'lng' || f.key === 'lat') continue; // 坐标由地图模块单独维护
    if (!(f.key in input)) continue;
    out[f.key] = schema.coerce(f.key, input[f.key]);
  }
  if (Number.isFinite(input.lng)) out.lng = Number(input.lng);
  if (Number.isFinite(input.lat)) out.lat = Number(input.lat);
  if (Array.isArray(input.polygon)) out.polygon = input.polygon.slice(0, 200);
  if (input.geoAddress !== undefined) out.geoAddress = String(input.geoAddress || '').slice(0, 200) || null;
  return out;
}

/**
 * 找出一条资产里超过数据库列长度的字段。
 * 用于导入前预检与结果提示——超长内容写入时会被截断，必须让用户知道，
 * 否则会出现「导进去了但证号少了一截」这种更难查的问题。
 */
function overLongFields(rec) {
  const lim = mysqldb.limitsOf('assets');
  const out = [];
  for (const f of schema.FIELDS) {
    if (!(f.key in rec)) continue;
    const v = rec[f.key];
    if (v === null || v === undefined || v === '') continue;
    // 数据库列上限与字段自身上限（如备注 2000 字）取较小值，保证旧库未迁移时也能提前预警
    const dbMax = lim[mysqldb.snake(f.key)] || 0;
    const max = dbMax && f.maxLength ? Math.min(dbMax, f.maxLength) : (dbMax || f.maxLength || 0);
    if (!max) continue;
    const s = typeof v === 'string' ? v : String(v);
    if (s.length > max) out.push({ key: f.key, label: f.label, len: s.length, max });
  }
  return out;
}
/** 把数据库原始异常翻译成人话（重点处理「字段超长」） */
function serverErrMessage(e) {
  const msg = (e && e.message) || String(e);
  if (/Data too long for column/i.test(msg)) {
    const m = /column '([^']+)'/i.exec(msg);
    const col = m ? m[1] : '';
    const fld = col ? schema.FIELD_MAP.get(mysqldb.camel(col)) : null;
    return `字段「${fld ? fld.label : col || '未知'}」的内容超出数据库长度上限，请精简后再试（${msg}）`;
  }
  if (e && (e.code === 'ER_DATA_TOO_LONG' || e.code === 'ER_TRUNCATED_WRONG_VALUE')) return mysqldb.friendlyError(e);
  return msg;
}
async function findById(id) { return repo.assets.byId(id); }

/* ------------------------------ 路由 ------------------------------ */

const routes = [];
const route = (method, re, handler) => routes.push({ method, re, handler });

async function requireAuth(req, res) {
  const user = await auth.userFromRequest(req);
  if (!user) { fail(res, 401, '未登录或登录已过期'); return null; }
  return user;
}

async function requirePerm(req, res, perm) {
  const user = await requireAuth(req, res);
  if (!user) return null;
  if (!auth.can(user, perm)) { fail(res, 403, `当前角色无「${perm}」权限`); return null; }
  return user;
}

/* ---- 健康检查 ---- */
route('GET', /^\/api\/health$/, async (req, res) => {
  const [assets, users] = await Promise.all([repo.assets.count(), repo.users.count()]);
  ok(res, { ok: true, time: time.nowIso(), assets, users });
});

/* ---- 登录 / 登出 / 当前用户 ---- */
route('POST', /^\/api\/auth\/login$/, async (req, res) => {
  let body;
  try { body = JSON.parse((await readBody(req, 8192)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  const username = String(body.username || '').trim();
  const password = String(body.password || '');
  const user = await repo.users.byUsername(username);
  if (!user || user.disabled) return fail(res, 401, '用户名或密码错误');
  if (auth.hashPassword(password, user.salt) !== user.hash) return fail(res, 401, '用户名或密码错误');
  await repo.users.touchLogin(user.id);
  await store.log(user, '登录', '系统', `IP ${(req.socket.remoteAddress || '').replace('::ffff:', '')}`);
  ok(res, { token: auth.createToken(user), user: auth.publicUser(user), ttl: auth.TOKEN_TTL });
});

route('GET', /^\/api\/auth\/me$/, async (req, res) => {
  const user = await requireAuth(req, res);
  if (!user) return;
  const row = await repo.users.byId(user.id);
  ok(res, { user: auth.publicUser(row || user) });
});

route('POST', /^\/api\/auth\/logout$/, async (req, res) => {
  const user = await auth.userFromRequest(req);
  if (user) await store.log(user, '退出', '系统', '');
  ok(res, { ok: true });
});

route('POST', /^\/api\/auth\/change-password$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  let body;
  try { body = JSON.parse((await readBody(req, 8192)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  const u = await repo.users.byId(me.id);
  if (!u) return fail(res, 404, '用户不存在');
  if (auth.hashPassword(String(body.oldPassword || ''), u.salt) !== u.hash) return fail(res, 400, '原密码不正确');
  const np = String(body.newPassword || '');
  if (np.length < 6) return fail(res, 400, '新密码至少 6 位');
  const s = auth.salt();
  await repo.users.update(me.id, { salt: s, hash: auth.hashPassword(np, s) });
  await store.log(u, '修改密码', u.username, '');
  ok(res, { ok: true });
});

/* ---- 用户管理（用户 ↔ 单位对应关系） ---- */

/** 解析请求里的所属单位：优先 unitId，其次单位名称；都没有则不绑定（仅系统管理员可用） */
function resolveUserUnit(b) {
  if (b && b.unitId) {
    const u = org.unitById(String(b.unitId));
    if (u) return { id: u.id, name: u.name };
  }
  const name = String((b && b.unit) || '').trim();
  if (!name) return null;
  const u = org.unitByName(name);
  return { id: u ? u.id : '', name };
}

/** 校验操作者是否有权把用户分配到该单位 */
function checkAssignUnit(me, target) {
  if (org.isSysAdmin(me)) return null;
  if (!org.unitOfUser(me)) return null; // 未绑定单位的历史账号：沿用宽松行为
  if (!target) return '非系统管理员账号必须绑定所属单位';
  if (!org.canReadUnit(me, target.name)) return '只能把用户分配到本单位或其下级单位';
  return null;
}

route('GET', /^\/api\/users$/, async (req, res) => {
  const me = await requirePerm(req, res, 'user');
  if (!me) return;
  // 单位管理员只看得到本单位及下级单位的用户；系统管理员看全部
  const all = await repo.users.list();
  const rows = all.filter((u) => org.manageableUser(me, u) || u.id === me.id);
  ok(res, {
    rows: rows.map(auth.publicUser),
    roles: auth.ROLES,
    systemOnlyRoles: auth.SYSTEM_ONLY_ROLES,
    scopeUnit: (org.unitOfUser(me) || {}).name || '',
  });
});

/** 创建单个用户：单条接口与批量接口共用，保证校验规则一致 */
async function createOneUser(me, b) {
  const username = String(b.username || '').trim();
  if (!username) throw batchErr('用户名不能为空');
  if (await repo.users.existsUsername(username)) throw batchErr('用户名已存在');
  if (!auth.ROLES[b.role]) throw batchErr('角色不合法');
  if (auth.SYSTEM_ONLY_ROLES.includes(b.role) && !org.isSysAdmin(me)) {
    throw batchErr('只有系统管理员可以创建系统管理员账号', 403);
  }
  const target = resolveUserUnit(b);
  const deny = checkAssignUnit(me, target);
  if (deny) throw batchErr(deny, 403);
  // 系统管理员可酌情建「不绑定单位」的账号（视为全量可见）；其余角色必须绑定单位
  if (!org.isSysAdmin(me)) {
    if (b.role !== 'admin' && !target) throw batchErr('非系统管理员账号必须指定所属单位');
    if (b.role !== 'admin' && target && !org.unitByName(target.name)) throw batchErr('所属单位无效，请从单位列表中选择');
  }
  const s = auth.salt();
  const u = {
    id: await store.nextId('user'), username, name: String(b.name || username), role: b.role,
    unit: target ? target.name : '', unitId: target ? target.id : '',
    salt: s, hash: auth.hashPassword(String(b.password || '123456'), s),
    createdAt: time.nowIso(), lastLoginAt: null, disabled: false,
  };
  await repo.users.create(u);
  await store.log(me, '新增用户', username, `角色 ${auth.ROLES[b.role].label}${u.unit ? ' · ' + u.unit : ''}`);
  return u;
}

route('POST', /^\/api\/users$/, async (req, res) => {
  const me = await requirePerm(req, res, 'user');
  if (!me) return;
  let b; try { b = JSON.parse((await readBody(req, 8192)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  try { ok(res, { user: auth.publicUser(await createOneUser(me, b)) }); }
  catch (e) { fail(res, e.status || 400, e.message); }
});

route('PUT', /^\/api\/users\/([^/]+)$/, async (req, res, m) => {
  const me = await requirePerm(req, res, 'user');
  if (!me) return;
  const u = await repo.users.byId(m[1]);
  if (!u) return fail(res, 404, '用户不存在');
  if (!org.manageableUser(me, u)) return fail(res, 403, '无权管理该用户（仅系统管理员可管理系统管理员，其余只能管理本单位及下级单位的用户）');
  let b; try { b = JSON.parse((await readBody(req, 8192)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }

  if (b.role !== undefined) {
    if (!auth.ROLES[b.role]) return fail(res, 400, '角色不合法');
    if (auth.SYSTEM_ONLY_ROLES.includes(b.role) && !org.isSysAdmin(me)) {
      return fail(res, 403, '只有系统管理员可以设置系统管理员角色');
    }
    u.role = b.role;
  }
  if (b.unit !== undefined || b.unitId !== undefined) {
    const target = resolveUserUnit(b);
    const deny = checkAssignUnit(me, target);
    if (deny) return fail(res, 403, deny);
    u.unit = target ? target.name : '';
    u.unitId = target ? target.id : '';
  }
  const patch = {};
  if (b.role !== undefined) patch.role = u.role;
  if (b.unit !== undefined || b.unitId !== undefined) { patch.unit = u.unit; patch.unitId = u.unitId; }
  if (b.name !== undefined) patch.name = String(b.name);
  if (b.disabled !== undefined) patch.disabled = !!b.disabled;
  if (b.password) { patch.salt = auth.salt(); patch.hash = auth.hashPassword(String(b.password), patch.salt); }

  if (!org.isSysAdmin(me)) {
    const role = patch.role === undefined ? u.role : patch.role;
    const unit = patch.unit === undefined ? u.unit : patch.unit;
    if (role !== 'admin' && !unit) return fail(res, 400, '非系统管理员账号必须指定所属单位');
    if (role !== 'admin' && unit && !org.unitByName(unit)) return fail(res, 400, '所属单位无效，请从单位列表中选择');
  }

  Object.assign(u, patch);
  await repo.users.update(m[1], patch);

  await store.log(me, '修改用户', u.username, `角色 ${(auth.ROLES[u.role] || {}).label || u.role}${u.unit ? ' · ' + u.unit : ''}`);
  ok(res, { user: auth.publicUser(u) });
});

route('DELETE', /^\/api\/users\/([^/]+)$/, async (req, res, m) => {
  const me = await requirePerm(req, res, 'user');
  if (!me) return;
  const removed = await repo.users.byId(m[1]);
  if (!removed) return fail(res, 404, '用户不存在');
  if (removed.id === me.id) return fail(res, 400, '不能删除当前登录账号');
  if (!org.manageableUser(me, removed)) return fail(res, 403, '无权删除该用户');
  await repo.users.remove(m[1]);
  await store.log(me, '删除用户', removed.username, '');
  ok(res, { ok: true });
});

/* ---- 单位管理（层级：上级 / 下级） ---- */

/** 统一的单位行（含层级信息）；资产条数由数据层 GROUP BY 得出 */
/**
 * 单位简称校验：必填、长度不超 60、全库唯一。
 * 未填写时（历史数据 / 其它调用方）回退成全称，保证老数据也能正常显示。
 */
async function pickShortName(body, fullName, excludeId, strict) {
  const raw = String((body && body.shortName) || '').trim();
  // strict：调用方显式传了 shortName（新增/编辑表单），此时空值就是「没填」，必须报错；
  // 非 strict：历史调用方没这个概念（如导入时自动登记单位），回退成全称，保证不出现空简称。
  if (!raw && strict) return { error: '单位简称不能为空' };
  const value = raw || String(fullName || '').trim();
  if (!value) return { error: '单位简称不能为空' };
  if (value.length > 60) return { error: '单位简称请控制在 60 字以内' };
  const dup = (await repo.units.list())
    .find((x) => String(x.shortName || x.short_name || '').trim() === value && String(x.id) !== String(excludeId || ''));
  if (dup) return { error: `单位简称「${value}」已被「${dup.name}」占用` };
  return { value };
}

async function unitRows(me) {
  const rows = org.treeRows(null);
  const assetCount = await repo.units.assetCounts();
  rows.forEach((r) => { r.assetCount = assetCount[r.name] || 0; });
  return rows;
}

route('GET', /^\/api\/units$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  ok(res, {
    rows: await unitRows(me),
    // 当前用户可切换查看的单位（空数组 = 不限，系统管理员 / 未绑定单位）
    visible: org.visibleUnitNames(me) ? [...org.visibleUnitNames(me)] : null,
  });
});

/** 创建单个单位：单条接口与批量接口共用 */
async function createOneUnit(me, b) {
  const name = String(b.name || '').trim();
  if (!name) throw batchErr('单位名称不能为空');
  if (await repo.units.existsName(name)) throw batchErr('该单位已存在');
  // 单位简称：左侧单位树显示用，必填且全库唯一（避免树上出现两个同名节点）
  const shortName = await pickShortName(b, name, '', Object.prototype.hasOwnProperty.call(b, 'shortName'));
  if (shortName.error) throw batchErr(shortName.error);
  const parentId = String(b.parent || '');
  if (parentId && !org.unitById(parentId)) throw batchErr('上级单位不存在');
  const u = {
    id: await store.nextId('unit'), name, shortName: shortName.value, code: String(b.code || ''),
    parent: parentId,
    // 取同级现有最大序号 + 1（用「条数 + 1」会和既有 sort 撞号，顺序就乱了）
    sort: (await repo.units.list()).filter((x) => String(x.parent || '') === parentId)
      .reduce((mx, x) => Math.max(mx, Number(x.sort) || 0), 0) + 1,
  };
  await repo.units.create(u);
  await orgcache.refresh(); // 单位缓存变了，权限树要跟着变
  await store.log(me, '新增单位', name, parentId ? `上级：${org.unitById(parentId).name}` : '顶级单位');
  return u;
}

route('POST', /^\/api\/units$/, async (req, res) => {
  const me = await requirePerm(req, res, 'unit'); // 单位层级仅系统管理员可维护
  if (!me) return;
  let b; try { b = JSON.parse((await readBody(req, 8192)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  try { ok(res, { unit: await createOneUnit(me, b) }); }
  catch (e) { fail(res, e.status || 400, e.message); }
});

route('PUT', /^\/api\/units\/([^/]+)$/, async (req, res, m) => {
  const me = await requirePerm(req, res, 'unit');
  if (!me) return;
  const u = org.unitById(m[1]);
  if (!u) return fail(res, 404, '单位不存在');
  let b; try { b = JSON.parse((await readBody(req, 8192)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  // 先在局部变量里累积新值，全部校验通过后才落库；不就地修改缓存对象 u
  let name = u.name;
  let renamed = false;
  if (b.name !== undefined) {
    name = String(b.name || '').trim();
    if (!name) return fail(res, 400, '单位名称不能为空');
    if (await repo.units.existsName(name, u.id)) return fail(res, 400, '该单位已存在');
    renamed = name !== u.name;
  }
  let shortName = u.shortName;
  if (b.shortName !== undefined) {
    const sn = await pickShortName(b, name, u.id, true);
    if (sn.error) return fail(res, 400, sn.error);
    shortName = sn.value;
  }
  let code = u.code, sort = u.sort, parent = u.parent;
  if (b.code !== undefined) code = String(b.code || '');
  if (b.sort !== undefined) sort = Number(b.sort) || 0;
  if (b.parent !== undefined) {
    const pid = String(b.parent || '');
    if (pid === u.id) return fail(res, 400, '上级单位不能是自己');
    if (pid && !org.unitById(pid)) return fail(res, 400, '上级单位不存在');
    if (pid && org.isDescendant(u, pid)) return fail(res, 400, '不能把上级单位设为自己的下级单位');
    parent = pid;
  }
  const patch = { name, shortName, code, sort, parent };
  let synced = { assets: 0, users: 0 };
  if (renamed) {
    // 改名 + 级联更新资产/用户 + 更新单位表，全部在同一事务内完成
    synced = await repo.units.renameUnitFull(m[1], u.name, name, u.id, patch);
  } else {
    await repo.units.update(m[1], patch);
  }
  await orgcache.refresh();
  const syncNote = renamed ? `；同步更新资产 ${synced.assets} 条、用户 ${synced.users} 个的「所属单位」` : '';
  const detail = renamed
    ? `「${u.name}」→「${name}」${syncNote}`
    : (parent ? `上级：${(org.unitById(parent) || {}).name || ''}` : '顶级单位');
  await store.log(me, '修改单位', name, detail);
  ok(res, { unit: Object.assign({}, u, patch), renamed, syncedAssets: synced.assets, syncedUsers: synced.users });
});

/* ---- 单位排序（仅系统管理员）：同级内上移 / 下移 / 置顶 / 置底 ---- */
route('POST', /^\/api\/units\/sort$/, async (req, res) => {
  const me = await requirePerm(req, res, 'unit'); // 单位层级仅系统管理员可维护
  if (!me) return;
  let b; try { b = JSON.parse((await readBody(req, 8192)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  const u = org.unitById(String(b.id || ''));
  if (!u) return fail(res, 404, '单位不存在，请刷新后重试');
  const bySort = (a, b2) => (a.sort || 0) - (b2.sort || 0) || String(a.name).localeCompare(String(b2.name), 'zh-CN');
  const all = await repo.units.list();
  const sibs = all.filter((x) => String(x.parent || '') === String(u.parent || '')).sort(bySort);
  const idx = sibs.findIndex((x) => x.id === u.id);
  if (idx < 0) return fail(res, 400, '该单位不在同级列表中，请刷新后重试');

  let next = idx;
  const dir = String(b.dir || '').trim();
  const dirs = { up: idx - 1, down: idx + 1, top: 0, bottom: sibs.length - 1 };
  if (dir) {
    if (!(dir in dirs)) return fail(res, 400, '参数错误：dir 只能是 up / down / top / bottom');
    next = dirs[dir];
  } else if (b.to !== undefined && b.to !== null && b.to !== '') {
    next = Number(b.to) - 1;
    if (!Number.isFinite(next)) return fail(res, 400, '参数错误：to 必须是数字');
  } else {
    return fail(res, 400, '参数错误：需要 dir 或 to');
  }
  next = Math.min(sibs.length - 1, Math.max(0, next));
  if (next === idx) { ok(res, { moved: false, index: idx }); return; }

  const ordered = sibs.slice();
  ordered.splice(idx, 1);
  ordered.splice(next, 0, sibs[idx]);
  // 同级重新编号：避免历史 sort 值交叉导致顺序来回跳
  for (let i = 0; i < ordered.length; i++) await repo.units.update(ordered[i].id, { sort: i + 1 });
  await orgcache.refresh();
  const pName = u.parent ? ((org.unitById(u.parent) || {}).name || '') : '顶级单位';
  await store.log(me, '调整单位排序', u.name, `在「${pName}」下：第 ${idx + 1} 位 → 第 ${next + 1} 位`);
  ok(res, { moved: true, index: next, count: ordered.length });
});

/* ---- 单位序号（仅系统管理员）：逐单位录入序号并保存，序号原样作为同级 sort 权重 ----
 * 口径：序号在「同一上级」内生效，按数字升序；父单位始终在前、下级紧跟父单位。
 *      保存后单位管理表格、左侧单位树、报告参数汇总表都会按新序号同步重排。
 */
route('POST', /^\/api\/units\/order$/, async (req, res) => {
  const me = await requirePerm(req, res, 'unit'); // unit 权限仅系统管理员拥有
  if (!me) return;
  if (!org.isSysAdmin(me)) return fail(res, 403, '仅系统管理员可设置单位序号');
  let b;
  try { b = JSON.parse((await readBody(req, 65536)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  const orders = b && b.orders;
  if (!Array.isArray(orders) || !orders.length) return fail(res, 400, '序号列表不能为空');
  if (orders.length > 1000) return fail(res, 400, '单位数量超出上限');
  const all = await repo.units.list();
  const byId = new Map(all.map((u) => [String(u.id), u]));
  const seen = new Set();
  const patch = [];
  for (const it of orders) {
    const id = String((it && it.id) || '');
    const u = byId.get(id);
    if (!u) return fail(res, 400, '单位不存在或已被删除，请刷新后重试');
    if (seen.has(id)) return fail(res, 400, '单位序号存在重复项，请刷新后重试');
    seen.add(id);
    const raw = it.seq;
    const seq = Number(raw);
    if (raw === '' || raw === null || raw === undefined || !Number.isFinite(seq)) {
      return fail(res, 400, `单位「${u.name}」的序号必须是数字`);
    }
    if (!Number.isInteger(seq) || seq < 0 || seq > 999999) return fail(res, 400, `单位「${u.name}」的序号请填 0 ~ 999999 的整数`);
    patch.push({ id, name: u.name, seq });
  }
  // 必须提交全量，避免漏掉的单位保留旧序号造成顺序与界面显示不一致
  if (seen.size !== all.length) {
    return fail(res, 400, `请提交全部 ${all.length} 个单位的序号（当前 ${seen.size} 个），请刷新后重试`);
  }
  let changed = 0;
  for (const p of patch) {
    if (Number(byId.get(p.id).sort || 0) === p.seq) continue;
    await repo.units.update(p.id, { sort: p.seq });
    changed++;
  }
  await orgcache.refresh(); // 单位缓存变了，权限树 / 单位列表要跟着变
  await store.log(me, '设置单位序号', `共 ${patch.length} 个单位`, changed ? `更新 ${changed} 个序号` : '序号未变化');
  ok(res, { updated: changed, total: patch.length, rows: await unitRows(me) });
});

route('DELETE', /^\/api\/units\/([^/]+)$/, async (req, res, m) => {
  const me = await requirePerm(req, res, 'unit');
  if (!me) return;
  const removed = await repo.units.byId(m[1]);
  if (!removed) return fail(res, 404, '单位不存在');
  const kids = org.childrenOf(removed.id);
  if (kids.length) return fail(res, 400, `该单位下仍有 ${kids.length} 个下级单位，请先调整或删除下级单位`);
  const counts = await repo.units.assetCounts();
  const used = counts[removed.name] || 0;
  if (used) return fail(res, 400, `该单位下仍有 ${used} 条资产，不能删除`);
  await repo.units.remove(m[1]);
  // 清理失效的单位引用
  await repo.units.clearRefs(removed.id);
  await orgcache.refresh();
  await store.log(me, '删除单位', removed.name, '');
  ok(res, { ok: true });
});

/* ---- 资产列表 / 详情 ---- */
route('GET', /^\/api\/assets$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const u = new URL(req.url, 'http://localhost');
  const q = u.searchParams;
  // 筛选 / 排序 / 分页全部交给数据库完成；有待审批变更的资产由仓储层置顶
  const r = await repo.assets.search(q, org.unitScope(me));
  // 给当前页资产挂上待审批标记，台账据此做紫色高亮 +「待审批」角标
  try {
    const pending = await approval.pendingAssetMap(r.rows.map((x) => x.id));
    if (Object.keys(pending).length) {
      r.rows = r.rows.map((x) => pending[x.id]
        ? Object.assign({}, x, { approvalStatus: 'pending', approvalAction: pending[x.id].action, approvalId: pending[x.id].id })
        : x);
    }
  } catch (e) {
    // 老库尚未建审批表时不影响台账本身
    console.warn('[审批] 读取待审批标记失败：' + (e && e.message ? e.message : e));
  }
  ok(res, r);
});

// 当前筛选条件下「全部记录」的 id 列表（供表头全选跨分页选中所有匹配记录）
route('GET', /^\/api\/assets\/ids$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const ids = await repo.assets.listIds(q, org.unitScope(me));
  ok(res, { ids });
});

/* ---- 台账筛选下拉：按台账实际数据实时聚合（不读缓存、不含库里没出现的值） ---- */
route('GET', /^\/api\/assets\/filter-options$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  ok(res, await repo.assets.filterOptions(q, org.unitScope(me)));
});

route('GET', /^\/api\/assets\/([^/]+)$/, async (req, res, m) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const a = await findById(m[1]);
  if (!a) return fail(res, 404, '资产不存在');
  if (!org.canRead(me, a)) return fail(res, 403, '无权访问该单位数据');
  ok(res, { asset: a, readonly: !org.canWrite(me, a) });
});

route('POST', /^\/api\/assets$/, async (req, res) => {
  const me = await requirePerm(req, res, 'write');
  if (!me) return;
  let b; try { b = JSON.parse((await readBody(req, 1 << 20)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  const name = String(b.name || '').trim();
  if (!name) return fail(res, 400, '资产名称不能为空');
  const now = time.nowIso();
  const a = { id: await store.nextId('asset'), createdAt: now, updatedAt: now, createdBy: me.name, updatedBy: me.name };
  sanitizeAsset(b, a);
  const myUnit = org.unitOfUser(me);
  if (myUnit && !a.unit) a.unit = myUnit.name;
  // 资产编号只在「本单位」内唯一：不同单位允许使用相同编号
  const assetNo = String(a.assetNo || '').trim();
  if (assetNo && await repo.assets.existsAssetNo(assetNo, null, a.unit)) {
    return fail(res, 400, `资产编号 ${assetNo} 已在本单位（${a.unit || '未填写'}）存在`);
  }
  // 只能往自己有写权限的单位新增（系统管理员不受限）
  if (!org.canWriteUnit(me, a.unit)) {
    return fail(res, 403, org.canReadUnit(me, a.unit)
      ? '下级单位为只读，不能在该单位下新增资产'
      : `不能为其他单位（${a.unit || '未填写'}）新增资产`);
  }
  await repo.assets.create(a);
  await store.log(me, '新增资产', name, a.unit || '');
  ok(res, { asset: a });
});

route('PUT', /^\/api\/assets\/([^/]+)$/, async (req, res, m) => {
  const me = await requirePerm(req, res, 'write');
  if (!me) return;
  const a = await findById(m[1]);
  if (!a) return fail(res, 404, '资产不存在');
  if (!org.canWrite(me, a)) return fail(res, 403, writeDenyMsg(me, a));
  let b; try { b = JSON.parse((await readBody(req, 1 << 20)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  // 服务端兜底：下级单位改四项关键字段必须走「上传要件 + 审批」，不接受直接 PUT。
  // 前端在保存时已先行拦截并弹出要件上传窗；这里防止绕过界面直接调接口。
  if (!org.isSysAdmin(me) && approval.hasProtectedChange(a, b)) {
    return fail(res, 428, '「当前使用状态 / 资产分类 / 资产用途 / 是否有产权」变更需提交审批并上传要件');
  }
  // 不允许把资产改挂到其他单位（含下级单位：下级只读）
  if (b.unit !== undefined && String(b.unit || '') !== String(a.unit || '') && !org.canWriteUnit(me, b.unit)) {
    return fail(res, 403, org.canReadUnit(me, b.unit)
      ? '不能将资产改挂到只读的下级单位'
      : `不能将资产改挂到其他单位（${b.unit || '未填写'}）`);
  }
  if (b.assetNo && String(b.assetNo) !== a.assetNo) {
    const targetUnit = b.unit !== undefined ? String(b.unit || '') : String(a.unit || '');
    if (await repo.assets.existsAssetNo(String(b.assetNo), a.id, targetUnit)) {
      return fail(res, 400, `资产编号 ${b.assetNo} 已在本单位（${targetUnit || '未填写'}）存在`);
    }
  }
  const before = {};
  for (const f of schema.FIELDS) before[f.key] = a[f.key];
  sanitizeAsset(b, a);
  a.updatedAt = time.nowIso();
  a.updatedBy = me.name;
  const changed = schema.FIELDS.filter((f) => JSON.stringify(before[f.key]) !== JSON.stringify(a[f.key])).map((f) => f.label);
  await repo.assets.update(m[1], a);
  await store.log(me, '修改资产', a.name || a.id, changed.length ? `修改字段：${changed.slice(0, 8).join('、')}${changed.length > 8 ? ' 等' : ''}` : '无字段变化');
  ok(res, { asset: a, changed: changed.length });
});

route('DELETE', /^\/api\/assets\/([^/]+)$/, async (req, res, m) => {
  const me = await requirePerm(req, res, 'delete');
  if (!me) return;
  const removed = await repo.assets.byId(m[1]);
  if (!removed) return fail(res, 404, '资产不存在');
  if (!org.canWrite(me, removed)) return fail(res, 403, writeDenyMsg(me, removed));
  // 删除同样纳入审批：下级单位须先提交申请并上传要件，审批通过后才真正删除
  if (!org.isSysAdmin(me)) return fail(res, 428, '删除资产需提交审批并上传要件，请在资产台账提交申请');
  await repo.assets.remove(m[1]);
  if (removed) await images.removeAsset(removed.id); // 连带清理图片
  await store.log(me, '删除资产', removed.name || removed.id, '');
  ok(res, { ok: true });
});

route('POST', /^\/api\/assets\/batch-delete$/, async (req, res) => {
  const me = await requirePerm(req, res, 'delete');
  if (!me) return;
  // 批量删除绕过审批的风险较高：下级单位一律改为逐条提交申请
  if (!org.isSysAdmin(me)) return fail(res, 428, '下级单位删除资产需逐条提交审批并上传要件');
  let b; try { b = JSON.parse((await readBody(req, 1 << 20)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  const ids = new Set((b.ids || []).map(String));
  let removed = 0, denied = 0;
  // 先按权限挑出可删除的 id，再一次性交给数据库删除
  const candidates = await repo.assets.byIds([...ids]);
  const removable = [];
  for (const a of candidates) {
    if (!org.canWrite(me, a)) { denied++; continue; }
    removable.push(a.id);
    removed++;
  }
  for (const id of removable) await images.removeAsset(id); // 连带清理图片
  if (removable.length) await repo.assets.removeIds(removable);
  await store.log(me, '批量删除', `${removed} 条`, denied ? `${denied} 条因单位权限被跳过` : '');
  ok(res, { removed, denied });
});

/* ---- 房产图片（每条资产最多 9 张，单张 ≤ 2MB） ---- */

/** 取资产并按可见/可写权限校验，返回 { asset } 或 { error, code } */
async function assetForImage(me, id, needWrite) {
  const a = await findById(id);
  if (!a) return { error: '资产不存在', code: 404 };
  if (!org.canRead(me, a)) return { error: '无权访问该单位数据', code: 403 };
  if (needWrite && !org.canWrite(me, a)) return { error: writeDenyMsg(me, a), code: 403 };
  return { asset: a };
}

route('GET', /^\/api\/assets\/([^/]+)\/images$/, async (req, res, m) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const r = await assetForImage(me, m[1], false);
  if (r.error) return fail(res, r.code, r.error);
  ok(res, {
    assetId: r.asset.id,
    images: (await images.ofAsset(r.asset.id)).map(images.view),
    max: images.MAX_COUNT, maxSize: images.MAX_SIZE, labels: images.LABELS,
  });
});

route('POST', /^\/api\/assets\/([^/]+)\/images$/, async (req, res, m) => {
  const me = await requirePerm(req, res, 'write');
  if (!me) return;
  const r = await assetForImage(me, m[1], true);
  if (r.error) return fail(res, r.code, r.error);
  let b; try { b = JSON.parse((await readBody(req, 8 << 20)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  try {
    const img = await images.add(r.asset.id, b, me);
    await store.log(me, '上传房产图片', r.asset.name || r.asset.id, `${img.label}｜${Math.round(img.size / 1024)}KB`);
    ok(res, { image: img, images: (await images.ofAsset(r.asset.id)).map(images.view) });
  } catch (e) { fail(res, 400, e.message); }
});

route('PUT', /^\/api\/assets\/([^/]+)\/images\/([^/]+)$/, async (req, res, m) => {
  const me = await requirePerm(req, res, 'write');
  if (!me) return;
  const r = await assetForImage(me, m[1], true);
  if (r.error) return fail(res, r.code, r.error);
  let b; try { b = JSON.parse((await readBody(req, 8192)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  const img = await images.setLabel(r.asset.id, m[2], b && b.label);
  if (!img) return fail(res, 404, '图片不存在');
  ok(res, { image: img });
});

route('DELETE', /^\/api\/assets\/([^/]+)\/images\/([^/]+)$/, async (req, res, m) => {
  const me = await requirePerm(req, res, 'write');
  if (!me) return;
  const r = await assetForImage(me, m[1], true);
  if (r.error) return fail(res, r.code, r.error);
  if (!(await images.remove(r.asset.id, m[2]))) return fail(res, 404, '图片不存在');
  await store.log(me, '删除房产图片', r.asset.name || r.asset.id, '');
  ok(res, { ok: true });
});

/** 图片二进制：<img src> 无法带 Authorization 头，允许用 ?token= 携带令牌 */
route('GET', /^\/api\/assets\/([^/]+)\/images\/([^/]+)\/raw$/, async (req, res, m) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const r = await assetForImage(me, m[1], false);
  if (r.error) return fail(res, r.code, r.error);
  const f = await images.readFile(r.asset.id, m[2]);
  if (!f) return fail(res, 404, '图片不存在');
  // 局域网重复看图走 304 / 本地缓存，不再每次跨网重传原图
  const etag = '"' + f.buf.length.toString(16) + '-' + crypto.createHash('md5').update(f.buf).digest('hex').slice(0, 12) + '"';
  const head = {
    'Content-Type': f.mime,
    'Cache-Control': 'private, max-age=86400',
    'ETag': etag,
    'X-Content-Type-Options': 'nosniff',
    'Access-Control-Allow-Origin': '*',
  };
  if (String((req.headers && req.headers['if-none-match']) || '') === etag) {
    res.writeHead(304, head); res.end(); return;
  }
  head['Content-Length'] = f.buf.length;
  res.writeHead(200, head);
  res.end(f.buf);
});

/** 批量取多条资产的图片（地图/预览页一次拉齐，避免逐条请求） */
route('GET', /^\/api\/images$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const u = new URL(req.url, 'http://localhost');
  const ids = String(u.searchParams.get('ids') || '');
  const want = ids ? ids.split(',').map((s) => s.trim()).filter(Boolean) : null;
  const mine = await repo.assets.listIds(u.searchParams, org.unitScope(me));
  const allow = want ? want.filter((id) => mine.indexOf(id) >= 0) : mine;
  ok(res, { map: await images.groupBy(allow), max: images.MAX_COUNT, maxSize: images.MAX_SIZE });
});

/* ---- 行政区划边界：按单位取对应区县的边界，供地图勾绘分界线 ---- */
route('GET', /^\/api\/geo\/district$/, async (req, res) => {
  const me = await requirePerm(req, res, 'read');
  if (!me) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const unit = String(q.get('unit') || '').trim();
  // 未指定单位时退化为当前账号所属单位（含其下级）
  const names = unit
    ? (org.namesOfName(unit) || [unit])
    : (org.namesOfName(me.unit || '') || (me.unit ? [me.unit] : []));
  const seen = new Set();
  const targets = [];
  (names || []).forEach((n) => {
    const d = mapcfg.parseUnitDistrict(n);
    if (!d.name) return;
    const key = d.city + '|' + d.name;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(d);
  });
  // 纯内网离线部署：服务器也连不上外网时，别逐个区县白等在线接口超时。
  // 顶级单位下属 38 个区县，串行 15s 超时会让这个请求挂好几分钟，
  // 还会长期占着浏览器连接，拖慢同屏瓦片请求。ping() 结果本身带缓存。
  const mapCfg = await mapcfg.get();
  if (mapCfg.provider === 'offline' && !(await offlinemap.ping())) {
    ok(res, { unit, districts: [], offline: true });
    return;
  }
  // 江北区/渝北区在部分数据源（如腾讯位置服务）缺失边界，回退绘制两江新区边界，不提示报错
  const DISTRICT_FALLBACK = { '江北区': '两江新区', '渝北区': '两江新区' };
  const districts = [];
  // 每批 6 个并发：在线时 38 个区县由「38 次串行 RTT」降为 7 批
  for (let i = 0; i < targets.length; i += 6) {
    const batch = await Promise.all(targets.slice(i, i + 6).map(async (t) => {
      let r = await mapcfg.district(t.name, { city: t.city, maxOffset: 500 });
      const fb = DISTRICT_FALLBACK[t.name];
      if (!r.ok && fb) {
        const fr = await mapcfg.district(fb, { city: t.city, maxOffset: 500 });
        if (fr.ok) r = { ...fr, name: fb }; // 回退成功：直接取两江新区边界
      }
      // 主查询与回退都失败：仅对这两个区静默跳过（不返回那段报错文案）；其余区保留原提示
      if (!r.ok && fb) return null;
      return {
        city: t.city, name: r.name || t.name, ok: !!r.ok,
        msg: r.msg || '', rings: r.rings || [], source: r.source || '',
      };
    }));
    batch.forEach((d) => { if (d) districts.push(d); });
  }
  ok(res, { unit, districts });
});

/* ---- 地图标注 ---- */
route('PUT', /^\/api\/assets\/([^/]+)\/geo$/, async (req, res, m) => {
  const me = await requirePerm(req, res, 'geo');
  if (!me) return;
  const a = await findById(m[1]);
  if (!a) return fail(res, 404, '资产不存在');
  if (!org.canWrite(me, a)) return fail(res, 403, writeDenyMsg(me, a));
  let b; try { b = JSON.parse((await readBody(req, 1 << 20)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  if (b.lng === null || b.lat === null) {
    a.lng = null; a.lat = null; a.polygon = null;
    a.geoAt = null; a.geoBy = null;
  } else {
    const lng = Number(b.lng), lat = Number(b.lat);
    if (!Number.isFinite(lng) || !Number.isFinite(lat)) return fail(res, 400, '坐标不合法');
    if (lng < 73 || lng > 136 || lat < 3 || lat > 54) return fail(res, 400, '坐标超出中国境内范围');
    a.lng = Math.round(lng * 1e6) / 1e6;
    a.lat = Math.round(lat * 1e6) / 1e6;
    a.polygon = Array.isArray(b.polygon) ? b.polygon.filter((p) => Number.isFinite(p.lng) && Number.isFinite(p.lat)).slice(0, 200) : null;
    if (b.address) a.geoAddress = String(b.address).slice(0, 200);
    a.geoAt = time.nowIso();
    a.geoBy = me.name;
  }
  a.updatedAt = time.nowIso();
  a.updatedBy = me.name;
  await repo.assets.update(m[1], a);
  await store.log(me, a.lng ? '地图标注' : '清除标注', a.name || a.id, a.lng ? `${a.lng},${a.lat}` : '');
  ok(res, { asset: a });
});

route('POST', /^\/api\/assets\/geo\/batch$/, async (req, res) => {
  const me = await requirePerm(req, res, 'geo');
  if (!me) return;
  let b; try { b = JSON.parse((await readBody(req, 4 << 20)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  const items = Array.isArray(b.items) ? b.items : [];
  let done = 0;
  const now = time.nowIso();
  for (const it of items) {
    const a = await findById(String(it.id));
    if (!a) continue;
    if (!org.canWrite(me, a)) continue;
    if (!Number.isFinite(Number(it.lng)) || !Number.isFinite(Number(it.lat))) continue;
    a.lng = Math.round(Number(it.lng) * 1e6) / 1e6;
    a.lat = Math.round(Number(it.lat) * 1e6) / 1e6;
    if (it.address) a.geoAddress = String(it.address).slice(0, 200);
    a.geoAt = now; a.geoBy = me.name; a.updatedAt = now; a.updatedBy = me.name;
    await repo.assets.update(a.id, a);
    done++;
  }
  await store.log(me, '批量地理编码', `${done} 条`, '');
  ok(res, { updated: done });
});

/* ---- 统计看板 ---- */
route('GET', /^\/api\/stats$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  // 支持按当前单位（unit）等条件统计，供左侧单位树切换后刷新看板
  const u = new URL(req.url, 'http://localhost');
  const q = u.searchParams;
  const scope = org.unitScope(me);

  // 主指标：一条聚合 SQL 出结果；分组统计走 GROUP BY
  const base = await repo.assets.stats(q, scope);
  const [byCategory, byUseStatus, byUnit, byPurpose] = await Promise.all([
    repo.assets.groupBy('category', q, scope),
    repo.assets.groupBy('useStatus', q, scope),
    repo.assets.groupBy('unit', q, scope),
    repo.assets.groupBy('purpose', q, scope),
  ]);
  const [byUseUnit, byTitleForm] = await Promise.all([
    repo.assets.groupBy('useUnit', q, scope, 12),
    repo.assets.groupBy('titleType', q, scope, 10),
  ]);

  // 区县只能靠正则从地址里提取，数据库做不到，因此只取 location 一列在内存里归类
  // 区域分布：按资产经纬度 + 本地行政区边界判定；仅坐标无效时才回退地址文本
  const drows = await repo.assets.districtRows(q, scope);
  const byDistrict = district.summarize(drows, (r) => districtOf(r));

  const recent = await repo.assets.recent(q, scope, 8);

  ok(res, Object.assign({}, base, {
    byCategory, byUseStatus, byUnit, byUseUnit, byPurpose, byTitleForm, byDistrict, recent,
  }));
});

/* ---- 分析报告：按模板自动汇总生成 ---- */
route('GET', /^\/api\/report$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const u = new URL(req.url, 'http://localhost');
  const list = await repo.assets.listAll(u.searchParams, org.unitScope(me));
  const unitNames = [];
  list.forEach((a) => { const n = String(a.unit || ''); if (n && unitNames.indexOf(n) < 0) unitNames.push(n); });
  // 统计范围标题：前端区域快捷按钮可传 label（如「中心城区单位」）覆盖；
  // 未传时回退到单位参数或按结果里的单位数推断（兼容原单位树口径）。
  const labelParam = String(u.searchParams.get('label') || '').trim();
  const scopeLabel = labelParam
    || String(u.searchParams.get('unit') || '').trim()
    || (unitNames.length === 1 ? unitNames[0] : (unitNames.length ? '多个单位' : '全部单位'));
  // 报告参数 = 统计范围内各单位参数之和（各单位自行维护），全部为空则走引擎兜底推算
  // 区域组 / 自定义组传 unit=甲,乙&unitMode=exact：按列出的单位逐个汇总报告参数，
  // 不能把「甲,乙」当成一个单位名（否则参数取不到、退化为台账推算）。
  const rp = await reportcfg.resolve({
    unit: u.searchParams.get('unit'),
    unitMode: u.searchParams.get('unitMode'),
    unitNames,
  });
  // 系统管理员自定义的报告模板（存 settings.reportTemplate），未设置时用磁盘默认模板
  const customTpl = await repo.settings.get('reportTemplate', '');
  const r = await report.build(list, { unitNames, scopeLabel, params: rp.params, template: customTpl });
  r.meta = Object.assign({}, r.meta, {
    paramScope: rp.source,         // 'unit' 单单位 | 'sum' 多单位合计 | 'none' 无参数（推算）
    paramUnit: rp.unitName || '',
    paramCount: rp.count || 0,
  });
  ok(res, r);
});

/* ---- 分析报告模板文字：系统管理员可编辑，其他角色只读 ----
 * 模板正文存 settings.reportTemplate（markdown 文本，含 {{占位符}}）。
 * 未保存过时用磁盘默认 server/assets/report-template.md，保持升级兼容。
 * 模板只做占位符替换 + 受限 markdown→HTML（report.mdToHtml 内已 esc），无注入风险。 */
const REPORT_TPL_KEY = 'reportTemplate';
const REPORT_TPL_MAX = 30000;

route('GET', /^\/api\/settings\/report-template$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const custom = await repo.settings.get(REPORT_TPL_KEY, '');
  const template = report.pickTemplate(custom);
  ok(res, {
    template,
    isCustom: typeof custom === 'string' && custom.trim().length > 0,
    defaultTemplate: report.readTemplate(),
    tokens: report.templateTokens(report.readTemplate()),
    canEdit: org.isSysAdmin(me),
  });
});

route('PUT', /^\/api\/settings\/report-template$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  if (!org.isSysAdmin(me)) return fail(res, 403, '仅系统管理员可编辑分析报告模板');
  let b;
  try { b = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  const reset = !!(b && b.reset);
  let next = '';
  if (!reset) {
    next = typeof (b && b.template) === 'string' ? b.template : '';
    if (!next.trim()) return fail(res, 400, '模板内容不能为空');
    if (next.length > REPORT_TPL_MAX) return fail(res, 400, `模板内容超出 ${REPORT_TPL_MAX} 字上限`);
    if (next.indexOf('{{') < 0) return fail(res, 400, '模板中至少保留一个 {{占位符}}，否则报告无法自动汇总数据');
    // 只允许「已知占位符」；未知令牌会在报告里显示「—」，这里给出明确提示但不阻断保存。
    const known = new Set(report.templateTokens(report.readTemplate()));
    const unknown = report.templateTokens(next).filter((t) => !known.has(t));
    if (unknown.length) return fail(res, 400, '模板含未知占位符：' + unknown.join('、') + '（请用「占位符参考」里的令牌）');
  }
  await repo.settings.set(REPORT_TPL_KEY, reset ? '' : next);
  await store.log(me, reset ? '恢复分析报告默认模板' : '修改分析报告模板',
    '分析报告', reset ? '清除自定义模板' : `${next.length} 字`);
  ok(res, {
    template: report.pickTemplate(reset ? '' : next),
    isCustom: !reset,
    defaultTemplate: report.readTemplate(),
    tokens: report.templateTokens(report.readTemplate()),
    canEdit: true,
  });
});

/* ---- 帮助与感谢：正文文字（系统管理员可编辑，其他角色只读） ---- */
/* 只存「改过的文字」到 settings.helpContent；未保存过时前端用内置默认文案。
   值一律是纯文本（可含 **加粗** / *斜体* / `代码` 标记），由前端 esc 后渲染，
   服务端不解析 HTML，因此不存在注入风险。 */
const HELP_CONTENT_KEY = 'helpContent';
const HELP_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
const HELP_MAX_ITEMS = 200;
const HELP_MAX_LEN = 4000;
const HELP_MAX_TOTAL = 60000;

function normalizeHelpContent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('内容格式错误');
  const keys = Object.keys(input);
  if (keys.length > HELP_MAX_ITEMS) throw new Error(`内容条目过多（最多 ${HELP_MAX_ITEMS} 项）`);
  const out = {};
  let total = 0;
  for (const k of keys) {
    if (!HELP_KEY_RE.test(k)) throw new Error('字段标识不合法');
    const v = input[k];
    if (typeof v !== 'string') throw new Error(`「${k}」必须是文字`);
    if (v.length > HELP_MAX_LEN) throw new Error(`「${k}」超出 ${HELP_MAX_LEN} 字上限`);
    total += v.length;
    out[k] = v;
  }
  if (total > HELP_MAX_TOTAL) throw new Error('内容总长度超出上限');
  return out;
}

route('GET', /^\/api\/settings\/help$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const content = (await repo.settings.get(HELP_CONTENT_KEY, {})) || {};
  ok(res, { content, canEdit: org.isSysAdmin(me) });
});

route('PUT', /^\/api\/settings\/help$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  if (!org.isSysAdmin(me)) return fail(res, 403, '仅系统管理员可编辑帮助与感谢内容');
  let b;
  try { b = JSON.parse((await readBody(req, 256 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  let next;
  try { next = (b && b.reset) ? {} : normalizeHelpContent(b && b.content); }
  catch (e) { return fail(res, 400, (e && e.message) || '内容格式错误'); }
  await repo.settings.set(HELP_CONTENT_KEY, next);
  await store.log(me, (b && b.reset) ? '恢复帮助与感谢默认内容' : '修改帮助与感谢内容',
    '帮助与感谢', (b && b.reset) ? '清除自定义文字' : `${Object.keys(next).length} 段文字`);
  ok(res, { content: next, canEdit: true });
});

/* ---- 登录界面背景：公开读图 + 系统管理员上传 / 恢复默认 ---- */
/**
 * 登录页尚未登录，此接口必须公开。用内容 md5 做 ETag 且 no-cache：
 * 二次访问走 304 不重传图片，管理员换图后又能立刻生效。
 */
route('GET', /^\/api\/login-bg$/, async (req, res) => {
  const img = await loginbg.readImage();
  if (!img) { res.writeHead(204, { 'Cache-Control': 'no-cache' }); res.end(); return; }
  const etag = '"' + img.buf.length.toString(16) + '-' + crypto.createHash('md5').update(img.buf).digest('hex').slice(0, 12) + '"';
  const head = {
    'Content-Type': img.mime,
    'Cache-Control': 'no-cache',
    'ETag': etag,
    'Access-Control-Allow-Origin': '*',
  };
  const inm = String((req.headers && req.headers['if-none-match']) || '');
  if (inm === etag) { res.writeHead(304, head); res.end(); return; }
  head['Content-Length'] = img.buf.length;
  res.writeHead(200, head);
  res.end(img.buf);
});

route('GET', /^\/api\/settings\/login-bg$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  ok(res, await loginbg.info());
});

route('POST', /^\/api\/settings\/login-bg$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  let b;
  try { b = JSON.parse((await readBody(req, Math.ceil(loginbg.MAX_SIZE * 4 / 3) + 256 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误或图片过大'); }
  // 允许前端直接把 FileReader 的 dataURL 传上来；文件名只用于展示，不参与落盘路径。
  const raw = String((b && b.content) || '').replace(/^data:image\/[^;]+;base64,/i, '');
  let rec;
  try {
    rec = await loginbg.save(Buffer.from(raw, 'base64'), (b && b.name) || '', me.username || me.name || '');
  } catch (e) { return fail(res, 400, (e && e.message) || '图片保存失败'); }
  await store.log(me, '更换登录界面背景图片', '系统设置', `${rec.name} / ${(rec.size / 1024).toFixed(0)}KB`);
  ok(res, { custom: true, info: rec });
});

route('DELETE', /^\/api\/settings\/login-bg$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  await loginbg.reset();
  await store.log(me, '恢复登录界面默认背景', '系统设置', '清除自定义图片');
  ok(res, { custom: false, info: null });
});

/* ---- 报告参数：系统管理员看各单位汇总（只读），单位管理员维护本单位 ---- */
route('GET', /^\/api\/settings\/report$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const isAdmin = org.isSysAdmin(me);
  if (!isAdmin && me.role !== 'unitadmin') return fail(res, 403, '仅系统管理员或单位管理员可查看报告参数');
  const u = new URL(req.url, 'http://localhost');
  const v = await reportcfg.viewFor(me, (u.searchParams.get('unit') || '').trim());
  if (!v) return fail(res, 403, '账号未绑定单位，无法维护报告参数');
  ok(res, v);
});

route('PUT', /^\/api\/settings\/report$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const isAdmin = org.isSysAdmin(me);
  if (!isAdmin && me.role !== 'unitadmin') return fail(res, 403, '仅单位管理员可维护本单位的报告参数');
  let b; try { b = JSON.parse((await readBody(req, 8192)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }

  // 维护对象：系统管理员可指定任一单位；单位管理员固定为本单位
  let unitKey = String((b && b.unit) || '').trim();
  let unitName = '';
  if (!isAdmin) {
    const mine = org.unitOfUser(me);
    if (!mine) return fail(res, 403, '账号未绑定单位，无法维护报告参数');
    if (unitKey && unitKey !== mine.id) return fail(res, 403, '只能维护本单位的报告参数');
    unitKey = mine.id;
  }
  if (!unitKey) return fail(res, 400, '请指定要维护的单位（参数由各单位分别维护，系统设置只做汇总）');
  unitName = await reportcfg.nameOfKey(unitKey);
  // 顶级汇总单位参数由下级自动汇总，不可手工修改（防绕过前端直接调接口）
  if (await reportcfg.isAutoUnit(unitKey)) return fail(res, 403, '上级汇总单位的参数由下级自动汇总，不可修改');
  // 清除（reset）要允许针对「单位已删除、参数残留」的孤儿条目，否则这条设置永远清不掉
  if (!unitName && !(b && b.reset)) return fail(res, 400, '单位不存在，请刷新后重试');

  const before = await reportcfg.getUnit(unitKey);
  const next = (b && b.reset)
    ? await reportcfg.resetUnit(unitKey)
    : await reportcfg.setUnit(unitKey, b || {});
  const changed = reportcfg.PARAMS
    .filter((p) => String(next[p.key]) !== String(before[p.key]))
    .map((p) => `${p.label}：${before[p.key] === '' ? '（空）' : before[p.key]} → ${next[p.key] === '' ? '（空）' : next[p.key]}`);
  await store.log(me, '修改报告参数', unitName || unitKey, changed.join('；') || '无变化');
  ok(res, { values: next, unitKey, unitName, mode: 'unit' });
});

/* ---- 报告参数：系统管理员在汇总页批量代录（可清除未登记单位的残留条目） ---- */
route('PUT', /^\/api\/settings\/report\/batch$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  if (!org.isSysAdmin(me)) return fail(res, 403, '仅系统管理员可批量维护报告参数');
  let b;
  try { b = JSON.parse((await readBody(req, 65536)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  // 只接受汇总表里实际出现的单位 key，避免前端伪造 key 写入或删掉任意配置
  const allowed = new Set(((await reportcfg.summary()).rows || []).filter((r) => !r.auto).map((r) => r.key));
  const rows = (Array.isArray(b && b.rows) ? b.rows : [])
    .filter((r) => r && allowed.has(String(r.key || '').trim()))
    .map((r) => ({ key: String(r.key).trim(), values: r.values || {} }));
  const removes = (Array.isArray(b && b.removes) ? b.removes : [])
    .map((k) => String(k || '').trim())
    .filter((k) => allowed.has(k));
  const r = await reportcfg.saveBatch(rows, removes);
  const parts = [];
  if (r.touched.length) parts.push(`提交 ${r.touched.length} 个单位的参数`);
  if (r.removed.length) parts.push(`删除 ${r.removed.length} 个未登记单位条目`);
  await store.log(me, '批量维护报告参数', '', parts.join('；') || '无变化');
  ok(res, Object.assign(await reportcfg.summary(), { canEdit: true }));
});

/* ---- 批量新增用户 / 单位（Excel 模板：预览 → 确认写入） ---- */

function batchErr(msg, status) {
  const e = new Error(msg);
  e.status = status || 400;
  return e;
}

/** 角色文本 → role key（支持中文标签与 admin/unitadmin/editor/viewer） */
function batchRole(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (auth.ROLES[s]) return s;
  const hit = Object.keys(auth.ROLES).find((k) => auth.ROLES[k].label === s);
  if (hit) return hit;
  const low = s.toLowerCase();
  return auth.ROLES[low] ? low : '';
}

/** 按全称或简称找已登记单位 */
async function batchFindUnit(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  const list = await repo.units.list();
  return list.find((u) => String(u.name || '').trim() === s
    || String(u.shortName || u.short_name || '').trim() === s) || null;
}

/** 预览校验：用户（重名、角色、单位登记、密码） */
async function validateUserRows(me, rows) {
  const existing = new Set((await repo.users.list()).map((u) => String(u.username || '').toLowerCase()));
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    const v = r.values || {};
    const errors = [];
    const username = String(v.username || '').trim();
    if (!username) errors.push('用户名不能为空');
    else if (existing.has(username.toLowerCase()) || seen.has(username.toLowerCase())) errors.push('用户名已存在（库内或本文件重复）');
    const role = batchRole(v.role);
    if (!role) errors.push('角色无法识别（系统管理员 / 单位管理员 / 数据录入员 / 只读浏览员）');
    else if (auth.SYSTEM_ONLY_ROLES.includes(role) && !org.isSysAdmin(me)) errors.push('只有系统管理员可创建系统管理员账号');
    let unit = String(v.unit || '').trim();
    let unitId = '';
    if (unit) {
      const u = await batchFindUnit(unit);
      if (!u) errors.push(`所属单位「${unit}」未在单位管理中登记`);
      else { unit = u.name; unitId = u.id; }
    }
    const password = String(v.password || '').trim() || '123456';
    if (password.length < 6) errors.push('初始密码至少 6 位');
    out.push({
      line: r.line, ok: errors.length === 0, errors,
      data: { username, name: String(v.name || '').trim() || username, role, unit, unitId, password },
    });
    if (username) seen.add(username.toLowerCase());
  }
  return out;
}

/** 预览校验：单位（重名、简称占用、上级存在或在同一文件更靠前的行） */
async function validateUnitRows(me, rows) {
  const list = await repo.units.list();
  const names = new Set(list.map((u) => String(u.name || '').trim()));
  const shorts = new Set(list.map((u) => String(u.shortName || u.short_name || '').trim()).filter(Boolean));
  const pending = new Set(), pendingShorts = new Set();
  const out = [];
  for (const r of rows) {
    const v = r.values || {};
    const errors = [];
    const name = String(v.name || '').trim();
    const shortName = String(v.shortName || '').trim();
    if (!name) errors.push('单位全称不能为空');
    else if (names.has(name) || pending.has(name)) errors.push('单位已存在（库内或本文件重复）');
    if (!shortName) errors.push('单位简称不能为空');
    else if (shorts.has(shortName) || pendingShorts.has(shortName)) errors.push('单位简称已被占用');
    const parentName = String(v.parent || '').trim();
    let parent = '';
    if (parentName) {
      const u = list.find((x) => String(x.name || '').trim() === parentName
        || String(x.shortName || x.short_name || '').trim() === parentName);
      if (u) parent = u.id;
      else if (pending.has(parentName) || pendingShorts.has(parentName)) parent = '@pending:' + parentName;
      else errors.push(`上级单位「${parentName}」不存在（须已登记，或写在本文件更靠前的行）`);
    }
    out.push({
      line: r.line, ok: errors.length === 0, errors,
      data: { name, shortName, code: String(v.code || '').trim(), parent, parentName },
    });
    if (name) pending.add(name);
    if (shortName) pendingShorts.add(shortName);
  }
  return out;
}

/** 执行写入：逐条复用单条规则；单行失败不影响其它行，返回明细 */
async function runBatch(me, kind, rows) {
  const created = [], failed = [];
  for (const r of rows) {
    try {
      if (kind === 'users') {
        await createOneUser(me, r.data);
      } else {
        const d = Object.assign({}, r.data);
        if (String(d.parent || '').indexOf('@pending:') === 0) {
          const nm = String(d.parent).slice('@pending:'.length);
          const u = await batchFindUnit(nm);
          if (!u) throw batchErr(`上级单位「${nm}」尚未创建成功`);
          d.parent = u.id;
        }
        await createOneUnit(me, d);
      }
      created.push(r.line);
    } catch (e) {
      failed.push({
        line: r.line,
        name: String((r.data || {}).username || (r.data || {}).name || ''),
        reason: e.message,
      });
    }
  }
  await store.log(me, kind === 'users' ? '批量新增用户' : '批量新增单位', '',
    `成功 ${created.length} 条，失败 ${failed.length} 条`);
  return { created: created.length, failed };
}

/** 一个接口两种模式：content(base64) → 只预览不写库；rows → 确认写入 */
async function batchRoute(req, res, kind) {
  const me = await requirePerm(req, res, kind === 'users' ? 'user' : 'unit');
  if (!me) return;
  let b;
  try { b = JSON.parse((await readBody(req)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }

  if (b.content) {
    let parsed;
    try {
      const buf = Buffer.from(String(b.content).replace(/^data:[^;]*;base64,/, ''), 'base64');
      parsed = batchadmin.parseSheet(buf, kind);
    } catch (e) { return fail(res, 400, e.message); }
    if (parsed.missing.length) return fail(res, 400, `模板缺少必需列：${parsed.missing.join('、')}`);
    const rows = kind === 'users'
      ? await validateUserRows(me, parsed.rows)
      : await validateUnitRows(me, parsed.rows);
    return ok(res, {
      mode: 'preview', kind, sheetName: parsed.sheetName, headerRow: parsed.headerRow,
      columns: parsed.columns, rows, total: rows.length, valid: rows.filter((r) => r.ok).length,
    });
  }

  if (Array.isArray(b.rows)) {
    if (b.rows.length > 500) return fail(res, 400, '单次最多导入 500 行');
    const rows = b.rows.map((d, i) => ({ line: i + 1, data: d || {} }));
    return ok(res, Object.assign({ mode: 'commit', kind }, await runBatch(me, kind, rows)));
  }
  return fail(res, 400, '请提供 Excel 文件内容或待导入行');
}

route('POST', /^\/api\/users\/batch$/, (req, res) => batchRoute(req, res, 'users'));
route('POST', /^\/api\/units\/batch$/, (req, res) => batchRoute(req, res, 'units'));

/** 模板下载：按 kind 现场生成，避免用户找不到模板文件 */
route('GET', /^\/api\/batch-template$/, async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const kind = u.searchParams.get('kind') === 'units' ? 'units' : 'users';
  const me = await requirePerm(req, res, kind === 'units' ? 'unit' : 'user');
  if (!me) return;
  const buf = batchadmin.buildTemplate(kind);
  const name = kind === 'users' ? '批量新增用户模板.xlsx' : '批量新增单位模板.xlsx';
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Length': buf.length,
    'Content-Disposition': `attachment; filename="batch-${kind}-template.xlsx"; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Access-Control-Allow-Origin': '*',
  });
  res.end(buf);
});

/* ---- 数据备份与恢复（系统设置） ---- */

/** 备份/恢复资格：系统管理员、单位管理员（与系统设置页可见性一致） */
function checkBackupPerm(me) {
  return org.isSysAdmin(me) || me.role === 'unitadmin';
}

route('GET', /^\/api\/backup$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  if (!checkBackupPerm(me)) return fail(res, 403, '仅系统管理员或单位管理员可备份数据');
  const u = new URL(req.url, 'http://localhost');
  const stamp = time.todayDate().replace(/-/g, '');
  // images=0：用户选择「不含房产图片」，只导出业务数据；缺省/其他值维持完整备份
  const withImages = u.searchParams.get('images') !== '0';
  const imageLabel = withImages ? '含图片' : '不含图片';

  // ?format=json 保留纯 JSON（自动化测试用），一次性输出
  if (u.searchParams.get('format') === 'json') {
    let payload, buf;
    try {
      payload = await backup.build(me, u.searchParams.get('unit'), { withImages });
      buf = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
    } catch (e) { return fail(res, e.status || 400, e.message); }
    const tag = String(payload.scope.unit || '全部单位').replace(/[\\/:*?"<>|\s]+/g, '');
    const fname = `backup-${tag}-${stamp}.json`;
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': buf.length,
      'Content-Disposition': `attachment; filename="backup-${stamp}.json"; filename*=UTF-8''${encodeURIComponent(fname)}`,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    });
    res.end(buf);
    await store.log(me, '备份数据', payload.scope.label || '全部单位',
      `资产 ${payload.counts.assets} 条 / 单位 ${payload.counts.units} 个 / 用户 ${payload.counts.users} 个（纯 JSON·${imageLabel}）`);
    return;
  }

  // 默认 ZIP：流式写出（不设 Content-Length，走 chunked），前端读流显示进度条
  let pkg;
  try { pkg = await backup.buildPackageEntries(me, u.searchParams.get('unit'), { withImages }); }
  catch (e) { return fail(res, e.status || 400, e.message); }
  const tag = String(pkg.payload.scope.unit || '全部单位').replace(/[\\/:*?"<>|\s]+/g, '');
  const fname = `backup-${tag}-${stamp}.zip`;
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="backup-${stamp}.zip"; filename*=UTF-8''${encodeURIComponent(fname)}`,
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
  });
  try {
    const r = await writeZip(res, pkg.entries, { batchSize: 16 });
    res.end();
    await store.log(me, '备份数据', pkg.payload.scope.label || '全部单位',
      `资产 ${pkg.payload.counts.assets} 条 / 单位 ${pkg.payload.counts.units} 个 / 用户 ${pkg.payload.counts.users} 个`
      + ` / 图片文件 ${Math.max(0, r.count - 1)} 个（ZIP 单包·流式·${imageLabel}）`);
  } catch (e) {
    // 响应已开始，无法再改状态码：断开连接让前端报错
    console.error('[backup] 导出中断：', e && e.message);
    res.destroy();
  }
});

/** 读取本次请求里的备份文件（base64），兼容旧版直接提交 payload 对象 */
function parseRestoreBody(b) {
  if (!b || !b.content) return { payload: (b && b.payload) || b, files: [], zip: false };
  const buf = Buffer.from(String(b.content).replace(/^data:[^;]*;base64,/, ''), 'base64');
  const parsed = backup.parsePackage(buf); // ZIP（含图片）或旧版纯 JSON
  return { payload: parsed.payload, files: parsed.files, zip: parsed.zip };
}

/** 预览备份文件：只解析、不写库，供前端展示范围与内容统计 */
route('POST', /^\/api\/restore\/preview$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  if (!checkBackupPerm(me)) return fail(res, 403, '仅系统管理员或单位管理员可恢复数据');
  let b;
  try { b = JSON.parse((await readBody(req, 384 * 1024 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '备份文件过大或格式错误'); }
  try {
    const { payload, files, zip } = parseRestoreBody(b);
    if (!payload || payload.format !== backup.FORMAT) {
      return fail(res, 400, '这不是本系统的备份文件（格式标识不匹配）');
    }
    const gate = await backup.inspectRestore(me, payload, { files });
    ok(res, {
      format: payload.format, version: payload.version || 1,
      exportedAt: payload.exportedAt || '', exportedBy: payload.exportedBy || '',
      scope: payload.scope || {}, counts: payload.counts || {},
      imageFiles: files.length, zip,
      // 与真正恢复完全相同的越权校验：含范围外数据时前端立即提示并禁用「开始恢复」
      allowed: gate.allowed, reason: gate.reason, bad: gate.bad, scopeLabel: gate.scopeLabel,
    });
  } catch (e) {
    fail(res, e.status || 400, e.message);
  }
});

route('POST', /^\/api\/restore$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  if (!checkBackupPerm(me)) return fail(res, 403, '仅系统管理员或单位管理员可恢复数据');
  let b;
  try { b = JSON.parse((await readBody(req, 384 * 1024 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '备份文件过大或格式错误'); }
  try {
    const { payload, files } = parseRestoreBody(b);
    const r = await backup.restore(me, payload, { mode: (b && b.mode) || 'merge', files });
    await store.log(me, '恢复数据', `${r.scopeLabel}（${r.mode === 'replace' ? '覆盖' : '合并'}）`, r.summary);
    ok(res, r);
  } catch (e) {
    fail(res, e.status || 400, e.message);
  }
});

/* 分块流式恢复：大包分块上传 + 后台写入 + 进度查询（与离线地图导入同款交互） */
route('POST', /^\/api\/restore\/upload\/begin$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  if (!checkBackupPerm(me)) return fail(res, 403, '仅系统管理员或单位管理员可恢复数据');
  let b;
  try { b = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  try { return ok(res, backup.beginRestore(b.total, b.name, me)); }
  catch (e) { return fail(res, e.status || 400, e.message); }
});

route('POST', /^\/api\/restore\/upload\/chunk$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  if (!checkBackupPerm(me)) return fail(res, 403, '仅系统管理员或单位管理员可恢复数据');
  let b;
  try { b = JSON.parse((await readBody(req, 12 * 1024 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '数据块格式错误或过大'); }
  try { return ok(res, await backup.appendRestoreChunk(b.id, b.content)); }
  catch (e) { return fail(res, e.status || 400, e.message); }
});

route('POST', /^\/api\/restore\/upload\/preview$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  if (!checkBackupPerm(me)) return fail(res, 403, '仅系统管理员或单位管理员可恢复数据');
  let b;
  try { b = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  try { return ok(res, await backup.restorePreview(b.id)); }
  catch (e) { return fail(res, e.status || 400, e.message); }
});

route('POST', /^\/api\/restore\/upload\/finish$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  if (!checkBackupPerm(me)) return fail(res, 403, '仅系统管理员或单位管理员可恢复数据');
  let b;
  try { b = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  try {
    return ok(res, backup.finishRestore(b.id, b.mode, async (r) => {
      await store.log(me, '恢复数据', `${r.scopeLabel}（${r.mode === 'replace' ? '覆盖' : '合并'}）`, r.summary);
    }));
  } catch (e) { return fail(res, e.status || 400, e.message); }
});

route('GET', /^\/api\/restore\/upload\/progress$/, async (req, res) => {
  if (!(await requireAuth(req, res))) return;
  ok(res, backup.restoreState());
});

route('POST', /^\/api\/restore\/upload\/abort$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  let b;
  try { b = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  try { return ok(res, backup.abortRestore(b.id)); }
  catch (e) { return fail(res, e.status || 400, e.message); }
});

/**
 * 清除数据（恢复出厂设置）：清空全部业务数据与系统配置，重建默认账号。
 * 比备份/恢复更危险，因此：
 *   · 仅系统管理员（requireSysAdmin，单位管理员不可调用）；
 *   · 必须提交确认串 + 当前登录密码（在 cleardata.clearAll 内校验）；
 *   · 成功后所有令牌失效，前端会引导重新登录。
 */
route('POST', /^\/api\/system\/clear$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  let b;
  try { b = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  try {
    ok(res, await cleardata.clearAll(me, b));
  } catch (e) {
    fail(res, e.status || 400, e.message);
  }
});

/* ---- 枚举选项（含数据中已出现的值） ---- */
route('GET', /^\/api\/options$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  // 枚举候选值：已出现过的值用 DISTINCT 查，不再把资产读进内存扫描
  const scope = org.unitScope(me);
  const dyn = async (field) => {
    const vals = await repo.assets.distinct(field, scope);
    return vals.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  };
  const fields = [];
  for (const f of schema.FIELDS) {
    const extra = f.type === 'enum' ? await dyn(f.key) : [];
    const opts = [...new Set([...(f.options || []), ...extra])];
    fields.push({ key: f.key, label: f.label, type: f.type, group: f.group, unit: f.unit || '', options: opts, maxLength: f.maxLength || 0 });
  }
  const vis = org.visibleUnitNames(me);
  const meRow = await repo.users.byId(me.id);
  const myUnit = org.unitOfUser(me);
  const unitList = await repo.units.list();
  ok(res, {
    fields,
    groups: schema.GROUPS,
    units: unitList.filter((u) => !vis || vis.has(u.name)).map((u) => u.name),
    unitTree: org.treeRows(vis),
    roles: auth.ROLES,
    systemOnlyRoles: auth.SYSTEM_ONLY_ROLES,
    me: Object.assign(auth.publicUser(meRow || me), {
      unitPath: myUnit ? org.pathOf(myUnit) : '',
      canWriteUnits: org.writableUnitNames(me) ? [...org.writableUnitNames(me)] : null,
      canReadUnits: vis ? [...vis] : null,
    }),
  });
});

/* ------------------------------ 系统设置：地图服务 ------------------------------ */

/** 仅系统管理员可修改系统设置 */
async function requireSysAdmin(req, res) {
  const me = await requireAuth(req, res);
  if (!me) return null;
  if (!org.isSysAdmin(me)) { fail(res, 403, '仅系统管理员可修改系统设置'); return null; }
  return me;
}

/** 前端地图加载用：当前服务商 + Key + 默认视野（所有登录用户可读） */
route('GET', /^\/api\/map\/config$/, async (req, res) => {
  if (!(await requireAuth(req, res))) return;
  ok(res, { map: await mapcfg.publicConfig() });
});

/**
 * 天地图瓦片代理。
 * 浏览器 <img> 请求不会携带 Authorization，因此此接口不要求登录；但目标
 * 域名/路径/坐标在 mapconfig.fetchTile 里做了严格白名单，密钥也只从服务端
 * 配置读取，不接受前端指定，故不会变成开放代理。
 */
route('GET', /^\/api\/map\/tile$/, async (req, res) => {
  const q = new URL(req.url, 'http://localhost').searchParams;
  let r;
  try {
    r = await mapcfg.fetchTile(
      q.get('p'),
      q.get('TILECOL') || q.get('x'),
      q.get('TILEROW') || q.get('y'),
      q.get('TILEMATRIX') || q.get('z'),
    );
  } catch (e) {
    fail(res, 400, e.message);
    return;
  }
  if (r.status !== 200 || !/^image\//.test(r.type)) {
    // 在线底图取不到（密钥失效 / 外网中断）：标记服务端探测为离线，
    // 下次地图页拉取配置时会自动切到本机离线数据包。
    offlinemap.markOffline();
    fail(res, 502, '瓦片服务返回 ' + r.status);
    return;
  }
  res.writeHead(200, {
    'Content-Type': r.type,
    'Content-Length': r.buf.length,
    'Cache-Control': 'public, max-age=86400',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(r.buf);
});

/* ---- 离线地图数据包 ---- */

/** 在线地图可达性探测（服务端探测，结果带缓存） */
route('GET', /^\/api\/map\/ping$/, async (req, res) => {
  if (!(await requireAuth(req, res))) return;
  ok(res, { online: await offlinemap.ping() });
});

/** 离线包状态（所有登录用户可读，地图页据此决定能否降级） */
route('GET', /^\/api\/map\/offline\/status$/, async (req, res) => {
  if (!(await requireAuth(req, res))) return;
  ok(res, offlinemap.status());
});

/**
 * 本地瓦片读取。浏览器 <img> 不会带 Authorization，故与在线瓦片代理一样不要求登录；
 * 只接受纯数字瓦片坐标、路径由服务端拼接，不构成任意文件读取。
 * 缺片返回 204，前端会按父级瓦片放大（overzoom）自行兜底。
 */
route('GET', /^\/api\/map\/offline\/tile$/, async (req, res) => {
  const q = new URL(req.url, 'http://localhost').searchParams;
  const buf = await offlinemap.readTile(q.get('z'), q.get('x'), q.get('y'));
  if (!buf) { res.writeHead(204, { 'Cache-Control': 'public, max-age=3600' }); res.end(); return; }
  res.writeHead(200, {
    'Content-Type': 'image/png',
    'Content-Length': buf.length,
    'Cache-Control': 'public, max-age=604800',
    'Access-Control-Allow-Origin': '*',
  });
  res.end(buf);
});

/** 下载进度轮询（系统管理员） */
route('GET', /^\/api\/map\/offline\/progress$/, async (req, res) => {
  if (!(await requireSysAdmin(req, res))) return;
  ok(res, offlinemap.downloadState());
});

/** 启动下载 / 更新离线数据包（系统管理员，重复调用返回同一任务进度） */
route('POST', /^\/api\/map\/offline\/download$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  let b = {}; try { b = JSON.parse((await readBody(req, 8192)).toString('utf8')); } catch (e) { /* 允许空体 */ }
  const r = offlinemap.startDownload(b);
  await store.log(me, '下载离线地图数据包', '地图服务', '区域：重庆市，档位：' + (b.profile || 'standard'));
  ok(res, r);
});

/** 手动停止下载（系统管理员） */
route('POST', /^\/api\/map\/offline\/stop$/, async (req, res) => {
  if (!(await requireSysAdmin(req, res))) return;
  ok(res, offlinemap.stopDownload());
});

/**
 * 导出离线包为 zip，便于迁移到无法联网的内网机器。
 * 1.9 万片 / 128MB 必须流式写出：逐片异步读取、边读边发，
 * 不再把整个包读进内存并同步阻塞事件循环（否则点导出后全系统无响应）。
 */
route('GET', /^\/api\/map\/offline\/export$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  let entries;
  try { entries = offlinemap.exportEntries(); }
  catch (e) { return fail(res, 400, e.message); }
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': 'attachment; filename="offline-map-chongqing.zip"',
    'Cache-Control': 'no-store',
  });
  try {
    const r = await offlinemap.streamExport(res, entries);
    res.end();
    try {
      await store.log(me, '导出离线地图数据包', '地图服务',
        r.count + ' 个文件 / ' + (r.bytes / 1048576).toFixed(1) + ' MB');
    } catch (e) { /* 记日志失败不影响下载 */ }
  } catch (e) {
    // 响应已开始，无法再改状态码；断开连接让前端报错，并留下服务端日志
    console.error('[offline-export] 导出中断：', e && e.message);
    res.destroy();
  }
});

/** 导入离线包 zip（content 为 base64，严格校验条目名与数量后落盘） */
route('POST', /^\/api\/map\/offline\/import$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  let b;
  try { b = JSON.parse((await readBody(req, 520 * 1024 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误或数据包过大：' + e.message); }
  let raw = String(b.content || '').replace(/^data:[^,]*?,/, '');
  let buf;
  try { buf = Buffer.from(raw, 'base64'); } catch (e) { return fail(res, 400, 'base64 解析失败'); }
  let r;
  try { r = offlinemap.importZip(buf); } catch (e) { return fail(res, 400, e.message); }
  await store.log(me, '导入离线地图数据包', '地图服务', r.tiles + ' 片瓦片 / ' + (r.bytes / 1048576).toFixed(1) + ' MB');
  ok(res, { ok: true, tiles: r.tiles, bytes: r.bytes, status: offlinemap.status() });
});

/* 分块流式导入：大包不进内存、不阻塞事件循环，前端按阶段显示进度条 */
route('POST', /^\/api\/map\/offline\/import\/begin$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  let b;
  try { b = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  try { return ok(res, offlinemap.beginImport(b.total)); }
  catch (e) { return fail(res, 400, e.message); }
});

route('POST', /^\/api\/map\/offline\/import\/chunk$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  let b;
  try { b = JSON.parse((await readBody(req, 20 * 1024 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '数据块格式错误或过大'); }
  try { return ok(res, await offlinemap.appendImportChunk(b.id, b.content)); }
  catch (e) { return fail(res, 400, e.message); }
});

route('POST', /^\/api\/map\/offline\/import\/finish$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  let b;
  try { b = JSON.parse((await readBody(req, 64 * 1024)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  try { return ok(res, offlinemap.finishImport(b.id)); }
  catch (e) { return fail(res, 400, e.message); }
});

route('GET', /^\/api\/map\/offline\/import\/progress$/, async (req, res) => {
  if (!(await requireSysAdmin(req, res))) return;
  ok(res, offlinemap.importState());
});

/** 设置页读取（完整配置 + 服务商注册指引），仅系统管理员 */
route('GET', /^\/api\/settings\/map$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  ok(res, await mapcfg.adminView());
});

route('PUT', /^\/api\/settings\/map$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  let b; try { b = JSON.parse((await readBody(req, 8192)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  const before = await mapcfg.get();
  const next = await mapcfg.set({
    provider: b.provider,
    keys: b.keys,
    center: b.center,
    endpoints: b.endpoints,
    offline: b.offline,
  });
  const changed = [];
  if (next.provider !== before.provider) {
    changed.push(`服务商 ${(mapcfg.PROVIDERS.find((p) => p.key === before.provider) || {}).name || before.provider} → ${(mapcfg.PROVIDERS.find((p) => p.key === next.provider) || {}).name || next.provider}`);
  }
  if (JSON.stringify(next.keys) !== JSON.stringify(before.keys)) changed.push('密钥已更新');
  if (JSON.stringify(next.center) !== JSON.stringify(before.center)) changed.push('默认视野已更新');
  if (next.offline.auto !== before.offline.auto) changed.push('断网自动切换：' + (next.offline.auto ? '开启' : '关闭'));
  await store.log(me, '修改系统设置', '地图服务', changed.join('；') || '无变化');
  ok(res, { map: next });
});

/** 连通性测试：用一次地理编码验证 Key 是否可用（不落库，便于先试后存） */
route('POST', /^\/api\/settings\/map\/test$/, async (req, res) => {
  const me = await requireSysAdmin(req, res);
  if (!me) return;
  let b; try { b = JSON.parse((await readBody(req, 8192)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  const cfg = await mapcfg.get();
  const provider = String(b.provider || cfg.provider);
  const key = String(b.key == null ? (cfg.keys[provider] || '') : b.key);
  const r = await mapcfg.testKey(provider, key);
  ok(res, r);
});

/* ---- 地理编码（服务端代理：天地图 / 腾讯 WebService） ---- */
route('GET', /^\/api\/geo\/geocode$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const address = String(q.get('address') || '').trim();
  if (!address) return fail(res, 400, '缺少 address 参数');
  const r = await mapcfg.geocode(address);
  if (!r) return fail(res, 502, '地理编码未返回结果，请检查系统设置里的地图服务与密钥');
  ok(res, r);
});

/** 地点搜索（关键词 → 候选地点列表，供地图标注页定位使用） */
route('GET', /^\/api\/geo\/search$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const keyword = String(q.get('keyword') || '').trim();
  if (!keyword) return fail(res, 400, '缺少 keyword 参数');
  const limit = Number(q.get('limit') || 10);
  const r = await mapcfg.search(keyword, limit);
  if (!r.ok) return fail(res, 502, r.msg || '地点搜索未返回结果，请检查系统设置里的地图服务与密钥');
  ok(res, { items: r.items });
});

route('GET', /^\/api\/geo\/reverse$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  // 注意：Number('') === 0，不能只判 isFinite，必须先确认参数非空
  const lngRaw = q.get('lng');
  const latRaw = q.get('lat');
  const lng = Number(lngRaw);
  const lat = Number(latRaw);
  if (!lngRaw || !latRaw || !Number.isFinite(lng) || !Number.isFinite(lat)) return fail(res, 400, '缺少或无效的 lng / lat 参数');
  const addr = await mapcfg.reverse(lng, lat);
  ok(res, { address: addr || '' });
});

/* ---- 操作日志 ---- */
route('GET', /^\/api\/logs$/, async (req, res) => {
  const me = await requirePerm(req, res, 'user');
  if (!me) return;
  // 系统管理员看全部；单位管理员只看本单位及下级单位用户的操作记录
  const names = org.visibleUnitNames(me);
  const rows = await store.listLogs(300, names);
  ok(res, { rows });
});

/* ---- Excel 导入：预览 ---- */
route('POST', /^\/api\/import\/preview$/, async (req, res) => {
  const me = await requirePerm(req, res, 'import');
  if (!me) return;
  let b; try { b = JSON.parse((await readBody(req)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  if (!b.content) return fail(res, 400, '缺少文件内容');
  let buf;
  try { buf = Buffer.from(String(b.content).replace(/^data:[^;]*;base64,/, ''), 'base64'); }
  catch (e) { return fail(res, 400, '文件内容解析失败'); }

  let parsed;
  try { parsed = parseExcel(buf); }
  catch (e) { return fail(res, 400, '无法解析该 Excel 文件：' + e.message); }

  const sheetName = b.sheet && parsed.sheets[b.sheet] ? b.sheet : parsed.sheetNames[0];
  const rows = parsed.sheets[sheetName] || [];
  const headerRowIndex = Number.isInteger(b.headerRow) && b.headerRow >= 0 ? b.headerRow : detectHeaderRow(rows);
  if (headerRowIndex < 0) return fail(res, 400, '未能识别表头行，请确认表格首行包含字段名');

  const headers = rows[headerRowIndex].map((h) => (h == null ? '' : String(h)));
  const colMap = schema.buildHeaderMap(headers);
  const { records, skipped } = extractRecords(rows, headerRowIndex, colMap);

  // 校验
  const seen = new Map();
  const issues = [];

  /**
   * 单位预检（放在最前面，因为它最致命）：
   *   · 行内「所属单位」不在本人可写范围 → 导入时整行会被跳过，这里提前标红；
   *   · 单位名没在「单位管理」里登记 → 提醒（系统管理员会按该名称建资产，可能出现同名不同写法）。
   */
  const writable = org.writableUnitNames(me);       // null = 系统管理员不限
  const knownUnits = new Set((await repo.units.list()).map((u) => String(u.name)));
  let unitBlocked = 0;
  records.forEach((r) => {
    const u = String(r.unit || '').trim();
    if (!u) return; // 空单位会由「默认所属单位」或本人所属单位兜底
    if (writable && !writable.has(u)) {
      unitBlocked++;
      const why = writable.size === 0
        ? '你的账号没有绑定所属单位（请联系系统管理员在「用户管理」里给该账号指定单位）'
        : `所属单位「${u}」不在你的可写范围内（${org.canReadUnit(me, u) ? '下级单位为只读' : '不是你管辖的单位'}）`;
      issues.push({
        row: r._row, level: 'error',
        msg: why + '，该行会被跳过。解决办法：在下方「默认所属单位」里填写你要导入的目标单位，或改用有该单位写权限的账号导入。',
      });
      return;
    }
    if (!knownUnits.has(u)) {
      issues.push({
        row: r._row, level: 'warn',
        msg: `所属单位「${u}」尚未在「单位管理」中登记，导入后会按这个名称建立资产（可与已登记单位对不上）。`,
      });
    }
  });

  let overLong = 0;   // 字段内容超过数据库长度上限的行数
  records.forEach((r, i) => {
    const ol = overLongFields(r);
    if (ol.length) {
      overLong++;
      issues.push({
        row: r._row, level: 'warn',
        msg: `字段内容超出长度上限，导入时会被截断：${ol.map((x) => `${x.label}（${x.len} 字 > 上限 ${x.max} 字）`).join('、')}。`
          + `若「${ol[0].label}」这一列看着不像证号/名称，请在上方「列对应关系」里改选正确的列。`,
      });
    }
    if (!r.name) issues.push({ row: r._row, level: 'warn', msg: '资产名称为空（将用系统内名称或编号兜底）' });
    const no = String(r.assetNo || '').trim();
    if (no) {
      // 编号只在「同一单位」内去重：不同单位允许相同编号（未填单位的归为一组，由默认单位兜底）
      const uk = String(r.unit || '').trim() + '\u0000' + no;
      if (seen.has(uk)) issues.push({ row: r._row, level: 'error', msg: `资产编号 ${no} 与第 ${seen.get(uk)} 行在同一单位内重复` });
      else seen.set(uk, r._row);
    }
    if (!Number.isFinite(r.area) && !Number.isFinite(r.originalValue)) {
      issues.push({ row: r._row, level: 'info', msg: '面积与原值均为空，请核对' });
    }
  });

  const token = 'imp_' + crypto.randomBytes(12).toString('hex');
  importCache.set(token, {
    ts: Date.now(), sheetName, headerRowIndex, colMap, records, rows, user: me.username,
    fileName: String(b.fileName || ''),
  });
  if (importCache.size > 40) {
    const oldest = [...importCache.entries()].sort((a, b2) => a[1].ts - b[1].ts)[0];
    if (oldest) importCache.delete(oldest[0]);
  }

  ok(res, {
    token,
    fileName: b.fileName || '',
    sheetNames: parsed.sheetNames,
    sheetName,
    headerRowIndex,
    mapping: headers.map((h, i) => ({ col: i, header: h, key: colMap[i], label: (schema.FIELD_MAP.get(colMap[i]) || {}).label || null })),
    unmatched: headers.map((h, i) => (h && !colMap[i] ? i : -1)).filter((i) => i >= 0),
    preview: records.slice(0, 12),
    total: records.length,
    skipped,
    issues: issues.slice(0, 200),
    issueCount: issues.length,
    unitBlocked,          // 因单位不可写、预计会被跳过的行数
    overLong,              // 字段内容超长、导入时会被截断的行数
    myUnit: (org.unitOfUser(me) || {}).name || '',
    canAllUnits: !writable,
  });
});

/* ---- Excel 导入：确认写入 ---- */
/** 导入进度查询：提交后前端轮询，phase=done/error 时前端停止并取提交结果 */
route('GET', /^\/api\/import\/progress$/, async (req, res) => {
  const me = await requirePerm(req, res, 'import');
  if (!me) return;
  const u = new URL(req.url, 'http://localhost');
  const token = String(u.searchParams.get('token') || '');
  const p = importProgress.get(token);
  if (!p) return ok(res, { phase: 'idle', done: 0, total: 0, label: '' });
  // 只有发起该导入会话的人能看进度
  const cache = importCache.get(token);
  if (cache && cache.user !== me.username) return ok(res, { phase: 'idle', done: 0, total: 0, label: '' });
  ok(res, { phase: p.phase, done: p.done, total: p.total, label: p.label || '' });
});

route('POST', /^\/api\/import\/commit$/, async (req, res) => {
  const me = await requirePerm(req, res, 'import');
  if (!me) return;
  let b; try { b = JSON.parse((await readBody(req, 1 << 20)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  const cache = importCache.get(String(b.token || ''));
  if (!cache) return fail(res, 400, '导入会话已过期，请重新上传文件');
  if (Date.now() - cache.ts > IMPORT_TTL) { importCache.delete(b.token); return fail(res, 400, '导入会话已过期，请重新上传文件'); }

  // 允许前端在确认前修正字段映射
  let records = cache.records;
  if (Array.isArray(b.mapping)) {
    const colMap = b.mapping.map((k) => (k ? String(k) : null));
    records = extractRecords(cache.rows, cache.headerRowIndex, colMap).records;
  }

  const mode = ['upsert', 'insert', 'replace'].includes(b.mode) ? b.mode : 'upsert';
  const defaultUnit = String(b.unit || '').trim();
  const now = time.nowIso();

  // 导入目标单位必须在本人的可写范围内（系统管理员不限）
  if (defaultUnit && !org.canWriteUnit(me, defaultUnit)) {
    return fail(res, 403, org.canReadUnit(me, defaultUnit)
      ? '下级单位为只读，不能向下级单位导入数据'
      : `不能向其他单位（${defaultUnit}）导入数据`);
  }
  if (defaultUnit && !(await repo.units.existsName(defaultUnit))) {
    if (!org.isSysAdmin(me)) return fail(res, 400, `单位「${defaultUnit}」尚未登记，请联系系统管理员在单位管理中登记`);
    await repo.units.create({
      id: await store.nextId('unit'), name: defaultUnit, shortName: defaultUnit, code: '', parent: '',
      // 导入时自动登记的单位一律挂在顶级，序号取顶级现有最大值 + 1
      sort: (await repo.units.list()).filter((x) => !x.parent)
        .reduce((mx, x) => Math.max(mx, Number(x.sort) || 0), 0) + 1,
    });
    await orgcache.refresh();
  }

  /* ---- 跨单位同编号确认闸门 ----
   * 库里存在同编号、但属于其它单位的资产时，先让前端弹「确认 / 放弃」。
   * 未确认（confirmed !== true）时只返回 needConfirm：不写库、不消耗预览 token。
   * 目标单位的计算与下方写入逻辑保持一致（含行内单位不可写时回落到默认所属单位）。
   */
  const chkMyUnit = org.unitOfUser(me);
  const unitOfRec = (rec) => {
    let u = String(rec.unit || '').trim();
    if (!u && defaultUnit) u = defaultUnit;
    if (!u && chkMyUnit) u = chkMyUnit.name;
    if (u && !org.canWriteUnit(me, u) && defaultUnit && org.canWriteUnit(me, defaultUnit)) u = defaultUnit;
    return u;
  };
  const checkNos = [...new Set(records.map((r) => String(r.assetNo || '').trim()).filter(Boolean))];
  const checkAssets = checkNos.length ? await repo.assets.byAssetNos(checkNos) : [];
  const noUnits = new Map();
  for (const a of checkAssets) {
    const no = String(a.assetNo || '');
    if (!noUnits.has(no)) noUnits.set(no, new Set());
    noUnits.get(no).add(String(a.unit || '').trim());
  }
  const conflicts = new Map();
  for (const r of records) {
    const no = String(r.assetNo || '').trim();
    if (!no) continue;
    const target = unitOfRec(r);
    const units = noUnits.get(no);
    if (!units) continue;
    // 本单位已有同编号 -> 本次是更新本单位资产，无需弹窗（即使别的单位也有同编号）
    if (units.has(target)) continue;
    for (const u of units) {
      if (u !== target) {
        const k = no + '\u0000' + u;
        if (!conflicts.has(k)) conflicts.set(k, { no, unit: u });
      }
    }
  }
  if (conflicts.size && b.confirmed !== true) {
    const cList = [...conflicts.values()];
    return ok(res, { needConfirm: true, conflicts: cList.slice(0, 20), conflictCount: cList.length });
  }
  // 探测模式：只做冲突检查，不写库（供前端在启动进度轮询前判断是否需要弹确认）
  if (b.probe === true) {
    return ok(res, { probe: true, needConfirm: false });
  }

  const q = new URLSearchParams();
  const totalSteps = records.length + (mode === 'replace' ? 1 : 0);

  if (mode === 'replace') {
    const before = await repo.assets.count();
    const writable = org.writableUnitNames(me);
    const gone = await repo.assets.listAll(q, writable);
    for (const a of gone) await images.removeAsset(a.id); // 连带清理被清空资产的图片
    await repo.assets.removeByUnits(writable ? [...writable] : null);
    await store.log(me, '清空数据', '导入前清空', `原有 ${before} 条`);
    importSetProgress(b.token, 'importing', 1, totalSteps, '已清空原有数据');
  }

  // 先把本批次涉及的资产编号一次性查出来，避免逐条查库。
  // 去重键 = 所属单位 + 资产编号：不同单位允许相同编号，彼此互不干扰。
  const nos = records.map((r) => String(r.assetNo || '').trim()).filter(Boolean);
  const keyOf = (unit, no) => String(unit || '') + '\u0000' + String(no || '');
  const byNo = new Map();
  for (const a of await repo.assets.byAssetNos(nos)) byNo.set(keyOf(a.unit, a.assetNo), a);

  let created = 0, updated = 0, skipped = 0, unitFallback = 0, truncated = 0;
  let processed = mode === 'replace' ? 1 : 0;  // 已完成步骤数（replace 的清空算 1 步）
  let lastPct = -1;   // 进度节流：百分比变化才上报，避免每条都写 Map
  const skips = [];   // 跳过明细：让用户知道每一行为什么没进来
  const truncs = [];  // 超长被截断的明细
  const pushSkip = (r, reason) => {
    skipped++;
    if (skips.length < 100) {
      skips.push({ row: r._row || 0, name: String(r.name || r.sysName || r.assetNo || '').slice(0, 40), unit: String(r.unit || ''), reason });
    }
  };

  for (const r of records) {
    const rec = Object.assign({}, r);
    const row = rec._row || 0;
    delete rec._row;
    if (defaultUnit && !rec.unit) rec.unit = defaultUnit;
    const myUnit = org.unitOfUser(me);
    if (myUnit && !rec.unit) rec.unit = myUnit.name;
    if (!rec.name) rec.name = rec.sysName || rec.assetNo || '未命名资产';
    // 字段超长：先记下来，写入时截断保存（不能因为一条脏数据让整次导入失败）
    const ol = overLongFields(rec);
    if (ol.length) {
      truncated++;
      if (truncs.length < 100) {
        truncs.push({
          row, name: String(rec.name || '').slice(0, 40),
          fields: ol.map((x) => `${x.label} ${x.len} 字 > 上限 ${x.max} 字`),
        });
      }
    }

    // 行内单位不可写（下级单位只读 / 非管辖单位）：
    // 优先回落到「默认所属单位」——用户在确认页显式选了目标单位，就按他选的来，
    // 而不是把整行丢掉；两者都不可写时才跳过，并记明原因。
    if (rec.unit && !org.canWriteUnit(me, rec.unit)) {
      if (defaultUnit && org.canWriteUnit(me, defaultUnit) && defaultUnit !== rec.unit) {
        rec.unit = defaultUnit;
        unitFallback++;
      } else {
        pushSkip(r, !myUnit && !org.isSysAdmin(me)
          ? '当前账号未绑定所属单位，无法导入（请联系系统管理员在「用户管理」里给该账号指定单位）'
          : (org.canReadUnit(me, rec.unit)
            ? `所属单位「${rec.unit}」是下级单位（只读），不能导入`
            : `所属单位「${rec.unit}」不在你的可写范围内`));
        continue;
      }
    }

    const no = String(rec.assetNo || '').trim();
    const exist = no ? byNo.get(keyOf(rec.unit, no)) : null;
    // 单行写入失败不再让整次导入 500：记下原因后继续处理后面的行
    try {
      if (exist) {
        if (mode === 'insert') { pushSkip(r, `本单位内资产编号 ${no} 已存在，当前模式为「仅新增」`); continue; }
        if (!org.canWrite(me, exist)) { pushSkip(r, `同编号资产「${exist.unit}」不在你的可写范围内`); continue; }
        const next = Object.assign({}, exist);
        sanitizeAsset(rec, next);
        next.updatedAt = now;
        next.updatedBy = me.name;
        await repo.assets.update(exist.id, next);
        updated++;
      } else {
        const a = { id: await store.nextId('asset'), createdAt: now, updatedAt: now, createdBy: me.name, updatedBy: me.name };
        sanitizeAsset(rec, a);
        await repo.assets.create(a);
        if (a.assetNo) byNo.set(keyOf(a.unit, a.assetNo), a);
        created++;
      }
    } catch (e) {
      pushSkip(r, '写入数据库失败：' + serverErrMessage(e));
    }
    // 进度上报：按百分比节流（每变化 1% 报一次），大批量导入也能平滑显示
    processed++;
    const pct = totalSteps ? Math.floor(processed / totalSteps * 100) : 100;
    if (pct !== lastPct) {
      lastPct = pct;
      importSetProgress(b.token, 'importing', processed, totalSteps, `正在写入第 ${processed} / ${records.length} 条`);
    }
  }

  importCache.delete(b.token);
  const notes = [];
  if (unitFallback) notes.push(`${unitFallback} 行的所属单位不可写，已按「默认所属单位 ${defaultUnit}」导入`);
  if (truncated) notes.push(`${truncated} 行有字段内容超出长度上限，已截断保存（详见下方「超长明细」）`);
  if (skipped) {
    // 同类原因合并计数，便于一眼看出主因
    const byReason = new Map();
    skips.forEach((s) => {
      const k = String(s.reason).replace(/「[^」]*」/g, '「…」');
      byReason.set(k, (byReason.get(k) || 0) + 1);
    });
    notes.push('跳过原因：' + [...byReason.entries()].map(([k, n]) => `${k}（${n} 条）`).join('；'));
  }
  await store.log(me, '导入数据', cache.fileName || 'Excel',
    `新增 ${created} 条，更新 ${updated} 条，跳过 ${skipped} 条${notes.length ? '；' + notes.join('；') : ''}`);
  importSetProgress(b.token, 'done', totalSteps, totalSteps, '导入完成');
  ok(res, {
    created, updated, skipped, unitFallback, truncated,
    skips, truncs, notes,
    total: await repo.assets.count(),
  });
});

/* ---- 数据质量检测（按《判断规则.docx》12 条规则 + 期限过期规则 + 产权面积非空） ---- */
route('GET', /^\/api\/quality\/check$/, async (req, res) => {
  const me = await requirePerm(req, res, 'read');
  if (!me) return;
  const u = new URL(req.url, 'http://localhost');
  const unit = String(u.searchParams.get('unit') || '').trim();
  // 与台账列表同口径：按当前账号可见范围取数，绝不越权；可选单位参数再收窄
  const q = new URLSearchParams();
  const scope = org.unitScope(me);
  if (unit) {
    // 系统管理员可传任意单位（不存在的单位名将自然查不到、返回 0 条）；
    // 普通用户只能检测自己可读的单位
    if (!org.isSysAdmin(me) && !org.canReadUnit(me, unit)) return fail(res, 403, '只能检测本单位及下级单位的数据');
    q.set('unit', unit); // 默认含全部下级，与台账单位树口径一致
  }
  try {
    const assets = await repo.assets.listAll(q, scope);
    const result = quality.checkAll(assets);
    ok(res, Object.assign(result, {
      scopeLabel: unit || (me.unit || '全部可见单位'),
      checkedAt: time.nowIso(),
    }));
  } catch (e) {
    fail(res, e.status || 400, '数据质量检测失败：' + (e && e.message ? e.message : String(e)));
  }
});

/* ---- 导出 ---- */
/** GET / POST 共用；q 是 URLSearchParams（POST 时由 JSON body 构造） */
async function doExport(me, q, res) {
  const format = q.get('format') === 'csv' ? 'csv' : 'xlsx';
  const ids = q.get('ids');
  const scope = org.unitScope(me);
  let rows;
  if (ids) {
    // 勾选导出：按 id 取，但仍要用可见范围再筛一遍，避免越权导出
    const picked = await repo.assets.byIds(ids.split(',').filter(Boolean));
    rows = scope ? picked.filter((a) => scope.has(String(a.unit || ''))) : picked;
  } else {
    rows = await repo.assets.listAll(q, scope);
  }
  const exportFields = schema.FIELDS.filter((f) => f.key !== 'rowNo');
  const header = exportFields.map((f) => f.label);
  const data = [header, ...rows.map((a) => exportFields.map((f) => (a[f.key] == null ? '' : a[f.key])))];

  const stamp = time.todayDate();
  if (format === 'csv') {
    const buf = buildCsv(data);
    res.writeHead(200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Length': buf.length,
      'Content-Disposition': `attachment; filename="assets-${stamp}.csv"`,
      'Access-Control-Allow-Origin': '*',
    });
    res.end(buf);
  } else {
    const buf = buildXlsx({
      name: '房产土地台账',
      rows: data,
      colWidths: exportFields.map((f) => f.width || 120),
    });
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Length': buf.length,
      'Content-Disposition': `attachment; filename="assets-${stamp}.xlsx"`,
      'Access-Control-Allow-Origin': '*',
    });
    res.end(buf);
  }
  await store.log(me, '导出数据', format, `${rows.length} 条`);
}

route('GET', /^\/api\/export$/, async (req, res) => {
  const me = await requirePerm(req, res, 'export');
  if (!me) return;
  await doExport(me, new URL(req.url, 'http://localhost').searchParams, res);
});

/* 勾选上千条时把 ID 拼进 URL 会被判 431（请求头过大），改走 POST + JSON body。
   GET 保留，兼容旧客户端与其它调用方。 */
route('POST', /^\/api\/export$/, async (req, res) => {
  const me = await requirePerm(req, res, 'export');
  if (!me) return;
  let b;
  try { b = JSON.parse((await readBody(req, 4 << 20)).toString('utf8')); }
  catch (e) { return fail(res, 400, '请求格式错误'); }
  const q = new URLSearchParams();
  Object.keys(b || {}).forEach((k) => {
    const v = b[k];
    if (v === null || v === undefined || v === '' || v === false) return;
    q.set(k, Array.isArray(v) ? v.join(',') : String(v));
  });
  await doExport(me, q, res);
});

/* ---- 导入模板 ---- */

/** 内置模板文件（由 tools/build-template.js 按源台账格式生成，随系统一起分发） */
const TEMPLATE_FILE = path.join(__dirname, 'assets', 'import-template.xlsx');
const TEMPLATE_NAME = '房产土地导入模板.xlsx';

/** 模板缺失时的兜底：按数据字典生成（表头 1-4 行合并 + 序号行 + 说明行） */
function fallbackTemplate() {
  const fields = schema.FIELDS.filter((f) => f.group !== 'geo');
  return buildXlsx({
    name: '汇总',
    rows: [
      fields.map((f) => ({ v: f.label, s: 0 })),
      fields.map(() => ({ v: '', s: 0 })),
      fields.map(() => ({ v: '', s: 0 })),
      fields.map(() => ({ v: '', s: 0 })),
      fields.map((f, i) => ({ v: i + 1, s: 1 })),
      fields.map((f) => ({ v: f.type === 'date' ? '日期格式 YYYY-MM-DD' : '', s: 2 })),
      fields.map(() => ({ v: '', s: 3 })),
    ],
    colWidths: fields.map((f) => Math.min(40, Math.max(9, (f.width || 110) / 7))),
    colWidthUnit: 'char',
    rowHeights: [19.5, 19.5, 19.5, 19.5, 19.5, 111.95],
    styles: [
      { font: { bold: true, size: 11, color: 'FF1F3864' }, fill: 'FFD9E1F2', border: true, align: { h: 'center', v: 'center', wrap: true } },
      { font: { bold: true, size: 10, color: 'FF7F6000' }, fill: 'FFFFF2CC', border: true, align: { h: 'center', v: 'center', wrap: true } },
      { font: { size: 10, color: 'FF7F6000' }, fill: 'FFFFF9E6', border: true, align: { h: 'left', v: 'top', wrap: true } },
      { font: { size: 11 }, border: true, align: { h: 'left', v: 'center', wrap: true } },
    ],
    freeze: { row: 6, col: 2 },
  });
}

/** 读取内置模板；不存在则现场生成并落盘，保证系统始终可用 */
function readTemplate() {
  try {
    if (fs.existsSync(TEMPLATE_FILE)) {
      const buf = fs.readFileSync(TEMPLATE_FILE);
      if (buf.length > 1000) return { buf, builtin: true };
    }
  } catch (e) { /* 忽略，走兜底 */ }
  const buf = fallbackTemplate();
  try {
    fs.mkdirSync(path.dirname(TEMPLATE_FILE), { recursive: true });
    fs.writeFileSync(TEMPLATE_FILE, buf);
  } catch (e) { /* 只读环境忽略 */ }
  return { buf, builtin: false };
}

route('GET', /^\/api\/import\/template$/, async (req, res) => {
  const me = await requirePerm(req, res, 'import');
  if (!me) return;
  const { buf } = readTemplate();
  res.writeHead(200, {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Length': buf.length,
    'Content-Disposition': `attachment; filename="import-template.xlsx"; filename*=UTF-8''${encodeURIComponent(TEMPLATE_NAME)}`,
    'Access-Control-Allow-Origin': '*',
  });
  res.end(buf);
});

/** 模板结构说明，供导入页展示（表头行、序号行、说明行、列数、字段匹配情况） */
route('GET', /^\/api\/import\/template\/info$/, async (req, res) => {
  const me = await requirePerm(req, res, 'import');
  if (!me) return;
  const { buf, builtin } = readTemplate();
  let info = { builtin, sheets: [], cols: 0, headerRow: 1, seqRow: 5, noteRow: 6, dataRow: 7, matched: 0, unmatched: [] };
  try {
    const p = parseExcel(buf);
    const rows = p.sheets[p.sheetNames[0]] || [];
    const hi = detectHeaderRow(rows);
    const headers = (rows[hi] || []).map((h) => (h == null ? '' : String(h)));
    let cols = 0;
    for (let i = 0; i < headers.length; i++) if (headers[i].trim()) cols = i + 1;
    const map = schema.buildHeaderMap(headers.slice(0, cols));
    info = {
      builtin,
      file: path.basename(TEMPLATE_FILE),
      size: buf.length,
      sheets: p.sheetNames,
      cols,
      headerRow: hi + 1,
      headerToRow: hi + 4,
      seqRow: hi + 5,
      noteRow: hi + 6,
      dataRow: hi + 7,
      matched: map.filter(Boolean).length,
      unmatched: headers.slice(0, cols).map((h, i) => (map[i] ? null : h)).filter(Boolean),
      fields: map.map((k, i) => ({ col: i, header: headers[i], key: k, label: (schema.FIELD_MAP.get(k) || {}).label || null })),
    };
  } catch (e) {
    info.error = e.message;
  }
  ok(res, info);
});

/* ---- 资产变更审批（下级提交要件 → 上级/系统管理员审批） ---- */

/** 看板「数据变化」：按当前可见范围列申请单，待审批优先 */
route('GET', /^\/api\/change-requests$/, async (req, res) => {
  const me = await requirePerm(req, res, 'read');
  if (!me) return;
  const q = new URL(req.url, 'http://localhost').searchParams;
  const unit = q.get('unit');
  try {
    ok(res, await approval.list(me, {
      unit: unit ? unit.split(',').map((s) => s.trim()).filter(Boolean) : null,
      status: q.get('status') || '',
    }));
  } catch (e) { fail(res, 500, (e && e.message) || '读取变更申请失败'); }
});

/** 下级单位提交申请：删除资产 / 修改四项关键字段 + 上传要件 */
route('POST', /^\/api\/change-requests$/, async (req, res) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  let b; try { b = JSON.parse((await readBody(req, 32 << 20)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  const perm = b && b.action === 'delete' ? 'delete' : 'write';
  if (!auth.can(me, perm)) return fail(res, 403, `当前角色无「${perm}」权限`);
  try {
    ok(res, { request: await approval.submit(me, b) });
  } catch (e) { fail(res, 400, (e && e.message) || '提交变更申请失败'); }
});

/** 审批：同意（真正落库）/ 拒绝（写回理由） */
route('POST', /^\/api\/change-requests\/([^/]+)\/(approve|reject)$/, async (req, res, m) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const row = await repo.changeRequests.byId(m[1]);
  if (!row) return fail(res, 404, '申请单不存在');
  if (!approval.canApprove(me, row)) return fail(res, 403, '只有上级单位管理员或系统管理员可以审批');
  let b; try { b = JSON.parse((await readBody(req, 8192)).toString('utf8')); } catch (e) { return fail(res, 400, '请求格式错误'); }
  try {
    ok(res, { request: await approval.decide(me, m[1], m[2], b && b.reason) });
  } catch (e) { fail(res, 400, (e && e.message) || '审批失败'); }
});

/** 下载审批要件：<img src> / window.open 均无法带 Authorization，这里支持 ?token= */
route('GET', /^\/api\/change-requests\/([^/]+)\/file\/([^/]+)$/, async (req, res, m) => {
  const me = await requireAuth(req, res);
  if (!me) return;
  const row = await repo.changeRequests.byId(m[1]);
  if (!row) return fail(res, 404, '申请单不存在');
  if (!org.canRead(me, { unit: row.unit })) return fail(res, 403, '无权访问该单位的审批资料');
  const f = await approval.fileOf(m[1], m[2]);
  if (!f) return fail(res, 404, '附件不存在');
  const etag = '"' + f.buf.length.toString(16) + '-' + crypto.createHash('md5').update(f.buf).digest('hex').slice(0, 12) + '"';
  const head = {
    'Content-Type': f.mime,
    'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(f.name),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'private, max-age=3600',
    'ETag': etag,
    'Access-Control-Allow-Origin': '*',
  };
  if (String((req.headers && req.headers['if-none-match']) || '') === etag) {
    res.writeHead(304, head); res.end(); return;
  }
  head['Content-Length'] = f.buf.length;
  res.writeHead(200, head);
  res.end(f.buf);
});

/* ------------------------------ 静态资源 ------------------------------ */

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (rel.startsWith('/api/')) { fail(res, 404, '接口不存在'); return; }
  const file = path.join(WEB_DIR, path.normalize(rel).replace(/^([/\\])+/, ''));
  if (!file.startsWith(WEB_DIR)) { fail(res, 403, '禁止访问'); return; }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    const idx = path.join(WEB_DIR, 'index.html');
    if (fs.existsSync(idx)) return sendFile(res, idx, MIME['.html']);
    return fail(res, 404, '前端尚未构建，请执行 node tools/build.js');
  }
  sendFile(res, file, MIME[path.extname(file).toLowerCase()]);
}

/* ------------------------------ 启动 ------------------------------ */

const server = http.createServer(async (req, res) => {
  res.req = req; // 供 sendJson / sendFile 读取 Accept-Encoding 与 If-None-Match
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Allow-Methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
    });
    res.end();
    return;
  }

  // 畸形 URL（如 '//'）不能让整个进程退出
  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch (e) {
    pathname = String(req.url || '/').split('?')[0] || '/';
  }
  if (pathname === '' || pathname === '//') pathname = '/';

  if (!pathname.startsWith('/api/')) {
    serveStatic(req, res, pathname);
    return;
  }

  for (const r of routes) {
    if (r.method !== req.method) continue;
    const m = r.re.exec(pathname);
    if (!m) continue;
    try {
      await r.handler(req, res, m);
    } catch (e) {
      console.error('[api]', req.method, pathname, e);
      if (!res.headersSent) fail(res, 500, '服务器内部错误：' + serverErrMessage(e));
    }
    return;
  }
  fail(res, 404, '接口不存在');
});

function startServer() {
  server.listen(PORT, HOST, async () => {
  console.log('');
  console.log('  房产土地信息管理系统 已启动');
  console.log(`  服务地址: http://${HOST}:${PORT}`);
  console.log(`  数据库: ${mysqldb.config().database} @ ${mysqldb.config().host}:${mysqldb.config().port}`);
  const mc = await mapcfg.get();
  const mp = (mapcfg.PROVIDERS.find((p) => p.key === mc.provider) || {}).name || mc.provider;
  console.log(`  默认账号: admin / admin123（系统管理员）  unitadmin / unitadmin123（单位管理员）`);
  console.log(`  地图服务: ${mp}${mc.keys[mc.provider] ? '（已配置密钥）' : '（未配置密钥，内置预览环境可免密钥）'} —— 可在「系统设置」中切换`);
  console.log('');
});
}

module.exports = { server };


/* ------------------------------ 启动 ------------------------------ */

/**
 * 先连数据库、建好单位缓存与默认账号，再开始监听端口。
 * 数据库连不上时给出可操作的提示，而不是抛一段驱动异常了事。
 */
bootstrap()
  .then(() => {
    const c = mysqldb.config();
    console.log(`[数据库] 已连接 ${c.user}@${c.host}:${c.port}/${c.database}`);
    startServer();
  })
  .catch((e) => {
    console.error('\n[启动失败] 数据库不可用：' + mysqldb.friendlyError(e));
    console.error('  请依次检查：');
    console.error('    1. MariaDB / MySQL 服务是否已启动（端口 ' + mysqldb.config().port + '）；');
    console.error('    2. data/dbconfig.json 里的 host / port / user / password / database 是否正确；');
    console.error('    3. 首次使用是否执行过 npm run db:init 建立数据库与数据表；');
    console.error('    4. 驱动是否安装：npm install\n');
    process.exit(1);
  });
