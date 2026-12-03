'use strict';
/**
 * backup —— 数据备份与恢复（系统设置 → 数据备份与恢复）
 *
 * 一、备份范围
 *   每个单位只能备份「本单位 + 全部下级单位」的数据；系统管理员额外可以备份整库。
 *   备份内容固定为 6 类（块 data 下）：
 *     units        单位信息（含层级 parent）
 *     assets       资产台账全字段（含 lng/lat/polygon/geo_* —— 即地图标注信息）
 *     images       房产图片**元信息**；二进制文件作为 ZIP 条目 images/<assetId>/<file> 一起打包
 *     users        用户信息与密码（salt + hash 原样导出，恢复后可用原密码登录）
 *     reportParams 分析报告参数（settings.reportUnits 中落在范围内的条目）
 *     map          地图服务配置（服务商 / 密钥 / 默认视野；仅系统管理员）
 *
 * 二、备份文件（单个文件）
 *   v2：ZIP 包 = backup.json（上述 JSON）+ images/<assetId>/<file>（图片二进制，store 不压缩）。
 *   v1：旧版纯 .json，只有元信息、不含图片文件 —— 仍可照常恢复，此时不改动本机现有图片。
 *   GET /api/backup?format=json 可导出纯 JSON（供自动化排查用，默认仍含图片元信息）。
 *   ?images=0 可主动排除房产图片（元信息与二进制都不进包）；缺省/?images=1 维持完整备份。
 *   payload.options.images 记录本次选择，恢复预览据此提示「未包含图片」。
 *
 * 三、恢复模式
 *   merge   合并（默认）：按 id 覆盖写入，范围内已有的、备份里没有的数据保留。
 *   replace 覆盖：先清空范围内现有的资产 / 图片（含磁盘文件）/ 用户 / 报告参数，再写入备份内容。
 *            **单位只做新增与更新，不删除** —— 删单位会让不在备份里的下级单位失去归属。
 *
 * 四、安全约束
 *   1. 非系统管理员只能恢复「本单位 + 全部下级」范围内的数据；inspectRestore() 按名称 + 现存 id
 *      双重校验单位 / 资产 / 图片 / 用户 / 报告参数，任何越界数据整包拒绝（不半写），预览接口复用同一规则；
 *   2. 覆盖模式若会删掉当前登录账号、而备份里又没有同名同 id 的账号，直接拒绝（防锁死）；
 *   3. 整库覆盖要求备份里至少有一个系统管理员账号，否则拒绝；
 *   4. 解压出的图片条目名必须严格匹配 images/<资产id>/<文件名>，且不超过单张大小上限，防路径穿越与解压炸弹。
 */
const fs = require('fs');
const path = require('path');
const repo = require('./repo.js');
const org = require('./org.js');
const time = require('./time.js');
const mapcfg = require('./mapconfig.js');
const orgcache = require('./orgcache.js');
const imgfs = require('./images.js');
const { buildZip } = require('./xlsx-writer.js');
const { readZip, readEntry } = require('./xlsx.js');
const zipReader = require('./zip-reader.js');

const FORMAT = 'estate-backup';
const VERSION = 2;
const ALL = '__all__';
const BACKUP_JSON = 'backup.json';
/* 容量上限：图片累计 2GB / 2 万张，上传整包 2.5GB。
 * 旧版 256MB / 5000 张 / 384MB，生产库图片一多整库备份就会被拒。
 * 导出端本来就是流式（writeZip 逐文件读），调大不增加内存；
 * 恢复端已改为磁盘随机读（openPackageFromDisk），调大同样不把整包读进内存。
 * ZIP32 中央目录偏移是 32 位（上限 4GB），故图片总量留余量取 2GB。
 * 可用环境变量覆盖，便于低配环境收紧或自动化验证。 */
const MB = 1024 * 1024;
const GB = 1024 * MB;
const numEnv = (name, def) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : def;
};
const MAX_PACKAGE_BYTES = numEnv('BACKUP_MAX_PACKAGE_BYTES', 2 * GB);
const MAX_IMAGE_FILES = numEnv('BACKUP_MAX_IMAGE_FILES', 20000);
const MAX_UPLOAD_BYTES = numEnv('BACKUP_MAX_UPLOAD_BYTES', Math.floor(2.5 * GB));
const MAX_UPLOAD_LABEL = (MAX_UPLOAD_BYTES / GB).toFixed(1) + 'GB';
const ROOT = path.join(__dirname, '..');
const RESTORE_TMP = path.join(ROOT, 'data', 'restore-tmp');
let restoreJob = null; // 当前分块恢复上传 / 后台写入任务

let APP_NAME = '';
try { APP_NAME = (require('../../package.json') || {}).name || ''; } catch (e) { APP_NAME = ''; }

function err(status, msg) { return Object.assign(new Error(msg), { status }); }

/** 判断某角色是否有备份/恢复资格（与系统设置页口径一致） */
function canBackup(user) {
  return !!user && (org.isSysAdmin(user) || user.role === 'unitadmin');
}

/* ------------------------------ 范围解析 ------------------------------ */

/**
 * 解析本次备份/恢复的单位范围
 * @param {Object} user
 * @param {string} unitParam 单位名；'__all__' 或空（仅系统管理员）= 整库
 * @returns {Promise<{all:boolean, rootName:string, rootId:string, units:Array, names:string[], label:string}>}
 */
async function resolveScope(user, unitParam) {
  const isAdmin = org.isSysAdmin(user);
  const req = String(unitParam || '').trim();

  if (isAdmin && (!req || req === ALL)) {
    return { all: true, rootName: '', rootId: '', units: null, names: null, label: '全部单位（整库）' };
  }

  let root = null;
  if (isAdmin) {
    root = org.unitByName(req);
    if (!root) throw err(400, `单位不存在：${req}`);
  } else {
    root = org.unitOfUser(user);
    if (!root) throw err(403, '当前账号未绑定所属单位，无法备份数据');
    if (req && req !== root.name) {
      const t = org.unitByName(req);
      if (!t || !org.isDescendant(root, t.id)) throw err(403, '只能备份本单位及其下级单位的数据');
      root = t;
    }
  }

  const list = [root].concat(org.descendantUnits(root));
  return {
    all: false,
    rootName: root.name,
    rootId: root.id,
    units: list,
    names: list.map((u) => u.name),
    label: list.length > 1 ? `${root.name}（含 ${list.length - 1} 个下级单位）` : root.name,
  };
}

/** 拼一个只带单位过滤的查询参数（unitMode=exact：范围已经展开过，不要再展开一次） */
function queryOf(names) {
  const q = new URLSearchParams();
  if (names && names.length) {
    q.set('unit', names.join(','));
    q.set('unitMode', 'exact');
  }
  return q;
}

/* ------------------------------ 备份 ------------------------------ */

/**
 * 生成备份包
 * @param {Object} user
 * @param {string} unitParam
 * @param {Object} opt { withImages:boolean } 默认 true；false 时不导出图片元信息与图片文件
 */
async function build(user, unitParam, opt) {
  if (!canBackup(user)) throw err(403, '仅系统管理员或单位管理员可备份数据');
  const scope = await resolveScope(user, unitParam);
  const isAdmin = org.isSysAdmin(user);
  const withImages = !opt || opt.withImages !== false;

  /* 单位 */
  const allUnits = await repo.units.list();
  const units = scope.all
    ? allUnits
    : allUnits.filter((u) => scope.units.some((x) => x.id === u.id));

  /* 资产（含地图标注字段） */
  const assets = await repo.assets.listAll(queryOf(scope.names), org.unitScope(user));

  /* 图片元信息（可选择不导出： images=0 / withImages=false） */
  let images = [];
  let imageFileCount = 0;
  if (withImages) {
    const assetIds = assets.map((a) => a.id);
    const grouped = assetIds.length ? await repo.images.groupByAssetIds(assetIds) : {};
    Object.keys(grouped).forEach((k) => (grouped[k] || []).forEach((img) => images.push(img)));
    imageFileCount = images.filter((img) => imgfs.hasBackupFile(img)).length;
  }

  /* 用户（含 salt / hash） */
  const allUsers = await repo.users.list();
  const unitIds = new Set(units.map((u) => u.id));
  const names = new Set(units.map((u) => u.name));
  // 单位管理员：有 unitId 时以 id 为权威（指向范围外就排除），无 unitId 才按名称判断，
  // 避免「unit 名称恰好相同、unitId 却属于别的单位」的脏账号被一起导出。
  // 非整库备份：只带范围内单位的用户；系统管理员账号一律不带（即使它的 unit 被挂在范围内，
  // 也常见是历史脏数据），否则单位管理员恢复时会因「禁止恢复系统管理员」被整包拒绝。
  const users = scope.all
    ? allUsers
    : allUsers.filter((u) => (String(u.role) !== 'admin') && (u.unitId
      ? unitIds.has(u.unitId)
      : names.has(String(u.unit || ''))));

  /* 分析报告参数 */
  const rpMap = (await repo.settings.get('reportUnits', {})) || {};
  const reportParams = {};
  Object.keys(rpMap || {}).forEach((k) => {
    if (scope.all) { reportParams[k] = rpMap[k]; return; }
    if (unitIds.has(k)) { reportParams[k] = rpMap[k]; return; }
    if (k.indexOf('v:') === 0 && names.has(k.slice(2))) reportParams[k] = rpMap[k];
  });

  /* 地图配置（仅系统管理员） */
  const map = isAdmin ? await mapcfg.get() : null;

  return {
    format: FORMAT,
    version: VERSION,
    app: APP_NAME,
    exportedAt: time.nowIso(),
    exportedBy: (user && (user.name || user.username)) || '',
    options: { images: withImages },
    scope: {
      unit: scope.all ? '' : scope.rootName,
      unitId: scope.all ? '' : scope.rootId,
      all: scope.all,
      label: scope.label,
      unitNames: scope.all ? [] : scope.names,
    },
    counts: {
      units: units.length,
      assets: assets.length,
      images: images.length,
      imageFiles: imageFileCount,
      users: users.length,
      reportParams: Object.keys(reportParams).length,
      map: map ? 1 : 0,
    },
    data: { units, assets, images, users, reportParams, map },
  };
}

/* ------------------------------ 单文件包（ZIP / 旧版 JSON） ------------------------------ */

/** 生成 ZIP 备份包所需条目：backup.json（Buffer）+ 图片文件（磁盘路径，由 writeZip 流式读） */
async function buildPackageEntries(user, unitParam, opt) {
  const payload = await build(user, unitParam, opt);
  const entries = [];
  let bytes = 0;
  const withImages = !payload.options || payload.options.images !== false;
  const imgs = withImages ? ((payload.data && payload.data.images) || []) : [];
  const seen = new Set();
  for (const img of imgs) {
    const file = imgfs.backupFilePath(img);
    if (!file || !fs.existsSync(file)) continue; // 磁盘缺文件：元信息仍进包，避免恢复时图片记录凭空消失
    const name = `images/${img.assetId}/${img.file}`;
    if (seen.has(name)) continue;
    seen.add(name);
    if (entries.length >= MAX_IMAGE_FILES) throw err(400, `图片数量超过备份上限（${MAX_IMAGE_FILES} 张），请按单位分别备份`);
    bytes += fs.statSync(file).size;
    if (bytes > MAX_PACKAGE_BYTES) throw err(400, `图片总大小超过备份上限（${MAX_PACKAGE_BYTES / GB} GB），请按单位分别备份`);
    entries.push({ name, file });
  }
  payload.counts.imageFiles = entries.length;
  payload.counts.imageBytes = bytes;
  const json = Buffer.from(JSON.stringify(payload, null, 2), 'utf8');
  return {
    payload, entries: [{ name: BACKUP_JSON, data: json }].concat(entries),
    fileCount: entries.length, fileBytes: bytes,
  };
}

/** 生成 ZIP 备份包（整包 Buffer，供旧调用方与自动化测试使用；HTTP 下载走流式条目） */
async function buildPackage(user, unitParam, opt) {
  const { payload, entries, fileCount, fileBytes } = await buildPackageEntries(user, unitParam, opt);
  const all = entries.map((e) => ({
    name: e.name,
    data: Buffer.isBuffer(e.data) ? e.data : fs.readFileSync(e.file),
  }));
  return { buf: buildZip(all), payload, fileCount, fileBytes };
}

/**
 * 解析上传的备份文件：ZIP（v2，含图片）或旧版纯 JSON（v1）。
 * @returns {{payload:Object, files:Array<{name:string, buf:Buffer}>, zip:boolean}}
 */
function parsePackage(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw err(400, '备份文件内容为空');
  if (buf[0] === 0x50 && buf[1] === 0x4b) {
    let entries;
    try { entries = readZip(buf); } catch (e) { throw err(400, '备份 ZIP 包损坏：' + e.message); }
    const meta = entries.get(BACKUP_JSON);
    if (!meta) throw err(400, '备份包缺少 backup.json，可能不是本系统的备份文件');
    let payload;
    try { payload = JSON.parse(readEntry(buf, meta).toString('utf8')); }
    catch (e) { throw err(400, '备份包内 backup.json 解析失败：' + e.message); }
    const files = [];
    let total = 0;
    for (const [name, entry] of entries) {
      if (!imgfs.BACKUP_NAME_RE.test(name)) continue; // 未知条目一律忽略
      if (files.length >= MAX_IMAGE_FILES) throw err(400, '备份包内图片数量超过上限');
      if (entry.compSize > imgfs.MAX_SIZE) throw err(400, '备份包内存在超过单张大小上限的图片：' + name);
      total += entry.compSize;
      if (total > MAX_PACKAGE_BYTES) throw err(400, '备份包内图片总大小超过上限');
      let data;
      try { data = readEntry(buf, entry); } catch (e) { continue; }
      files.push({ name, buf: Buffer.from(data) });
    }
    return { payload, files, zip: true };
  }
  let payload;
  try { payload = JSON.parse(buf.toString('utf8')); }
  catch (e) { throw err(400, '备份文件不是有效的 ZIP 或 JSON 格式'); }
  return { payload, files: [], zip: false };
}

/**
 * 从磁盘打开 ZIP 备份包：只读 EOCD + 中央目录 + backup.json（KB~MB 级），
 * 图片文件只在真正写回时按条目偏移随机读一张（带 CRC 校验），
 * 不再把整包（可能上 GB）读进内存 —— 否则分块上传虽落盘，收尾仍会 OOM。
 * 返回的 files 元素只有 {name, _entry}；调用方用 opt.readFile 按需取 buf。
 */
async function openPackageFromDisk(zipPath) {
  let z;
  try { z = await zipReader.open(zipPath); }
  catch (e) { throw err(400, '备份 ZIP 包损坏：' + e.message); }
  try {
    const meta = z.entries.find((e) => e.name === BACKUP_JSON);
    if (!meta) throw err(400, '备份包缺少 backup.json，可能不是本系统的备份文件');
    let payload;
    try { payload = JSON.parse((await zipReader.read(z, meta)).toString('utf8')); }
    catch (e) { throw err(400, '备份包内 backup.json 解析失败：' + e.message); }
    const files = [];
    let total = 0;
    for (const e of z.entries) {
      if (!imgfs.BACKUP_NAME_RE.test(e.name)) continue;
      if (files.length >= MAX_IMAGE_FILES) throw err(400, `备份包内图片数量超过上限（${MAX_IMAGE_FILES} 张）`);
      if (e.compSize > imgfs.MAX_SIZE) throw err(400, '备份包内存在超过单张大小上限的图片：' + e.name);
      total += e.compSize;
      if (total > MAX_PACKAGE_BYTES) throw err(400, `备份包内图片总大小超过上限（${MAX_PACKAGE_BYTES / GB} GB）`);
      files.push({ name: e.name, _entry: e });
    }
    const byName = new Map(z.entries.map((e) => [e.name, e]));
    const readFile = async (name) => {
      const e = byName.get(String(name || ''));
      return e ? zipReader.read(z, e) : null;
    };
    return { payload, files, zip: true, readFile, close: () => zipReader.close(z) };
  } catch (e) {
    await zipReader.close(z).catch(() => {});
    throw e;
  }
}

/** 上传后的备份文件：ZIP 走磁盘随机读；旧版纯 JSON（不含图片二进制，体量小）沿用整包解析 */
async function openUploadedPackage(p) {
  const fh = await fs.promises.open(p, 'r');
  let head;
  try { head = Buffer.alloc(2); await fh.read(head, 0, 2, 0); }
  finally { await fh.close(); }
  if (head[0] === 0x50 && head[1] === 0x4b) return openPackageFromDisk(p); // 'PK'
  const buf = await fs.promises.readFile(p);
  return Object.assign(parsePackage(buf), { readFile: async () => null, close: async () => {} });
}

/* ------------------------------ 恢复 ------------------------------ */

const CHUNK = 200;

async function existingIds(ids, fetch) {
  const set = new Set();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    if (!part.length) continue;
    (await fetch(part)).forEach((x) => set.add(x));
  }
  return set;
}

/**
 * 校验一份备份文件能否由该用户恢复（供 /api/restore/preview 与 restore() 共用）。
 *
 * 系统管理员不受限；单位管理员只允许「本单位 + 全部下级单位」范围内的数据，
 * 且是整包校验：任何一条越界数据都判定整包拒绝，绝不半写。
 *
 * 除按单位名称校验外，还要按 id 反查库中现存记录：备份可以把 unit 名称伪造成
 * 范围内的名字，却拿别的单位的 id 去 update，那样同样会改动别的单位的数据。
 * 校验覆盖单位 / 资产 / 图片（含 ZIP 条目）/ 用户 / 报告参数五类。
 *
 * @returns {Promise<{allowed:boolean, reason:string, bad:Object, scopeLabel:string}>}
 */
async function inspectRestore(user, payload, opt) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const d = (p.data && typeof p.data === 'object') ? p.data : {};
  if (org.isSysAdmin(user)) {
    return { allowed: true, reason: '', bad: {}, scopeLabel: '全部单位（整库）' };
  }

  const root = org.unitOfUser(user);
  if (!root) {
    return { allowed: false, reason: '当前账号未绑定所属单位，无法恢复数据', bad: {}, scopeLabel: '' };
  }
  const names = new Set(org.subtreeNames(root));
  const scopeLabel = `${root.name}（含全部下级单位）`;

  const inUnits = Array.isArray(d.units) ? d.units : [];
  const inAssets = Array.isArray(d.assets) ? d.assets : [];
  const inImages = Array.isArray(d.images) ? d.images : [];
  const inUsers = Array.isArray(d.users) ? d.users : [];
  const inParams = (d.reportParams && typeof d.reportParams === 'object') ? d.reportParams : {};
  const pkgFiles = (opt && Array.isArray(opt.files)) ? opt.files : [];
  const bad = { units: 0, assets: 0, images: 0, users: 0, reportParams: 0 };

  /* 现存数据按 id 建索引，用于识别「伪造名称、冒用别人的 id」 */
  const curUnits = await repo.units.list();
  const curUnitNameById = new Map(curUnits.map((u) => [u.id, String(u.name || '')]));
  const backupUnitNameById = new Map();
  inUnits.forEach((u) => { if (u && u.id) backupUnitNameById.set(u.id, String(u.name || '')); });

  const assetIds = inAssets.map((a) => a && a.id).filter(Boolean);
  const curAssetUnitById = new Map();
  for (let i = 0; i < assetIds.length; i += CHUNK) {
    const rows = await repo.assets.byIds(assetIds.slice(i, i + CHUNK));
    rows.forEach((a) => curAssetUnitById.set(a.id, String(a.unit || '')));
  }

  const curUsers = await repo.users.list();
  const curUserById = new Map(curUsers.map((u) => [u.id, u]));
  const curUserByName = new Map(curUsers.map((u) => [String(u.username), u]));

  const inRange = (nm) => names.has(String(nm || ''));
  const outsideById = (id, index) => {
    if (!id || !index.has(id)) return false; // 新记录，不冒用现存 id
    return !inRange(index.get(id));
  };

  /* 1. 单位：名称在范围内；若 id 对应现存单位，该现存单位也必须在范围内 */
  inUnits.forEach((u) => {
    if (!inRange(u && u.name) || outsideById(u && u.id, curUnitNameById)) bad.units++;
  });

  /* 2. 资产：unit 名称在范围内；若 id 对应现存资产，该现存资产的单位也必须在范围内 */
  const backupAssetIds = new Set();
  const backupAssetUnit = new Map();
  inAssets.forEach((a) => {
    if (!a || !a.id) return; // 无 id 的记录写入阶段会被跳过，不算越界
    backupAssetIds.add(a.id);
    backupAssetUnit.set(a.id, String(a.unit || ''));
    if (!inRange(a.unit) || outsideById(a.id, curAssetUnitById)) bad.assets++;
  });

  /* 3. 图片：元信息与 ZIP 条目都只能挂在「本次备份里、且单位在范围内」的资产上 */
  const badImageAsset = (aid) => {
    if (!aid || !backupAssetIds.has(aid)) return true;
    if (!inRange(backupAssetUnit.get(aid))) return true;
    return outsideById(aid, curAssetUnitById);
  };
  inImages.forEach((img) => {
    if (!img || !img.assetId) return; // 无 assetId 的记录写入阶段会被跳过
    if (badImageAsset(img.assetId)) bad.images++;
  });
  pkgFiles.forEach((f) => {
    const m = /^images\/([^/]+)\//.exec(String((f && f.name) || ''));
    if (badImageAsset(m ? m[1] : '')) bad.images++;
  });

  /* 4. 用户：与备份筛选、org.unitOfUser 一致，以 unitId 为权威，unit 名称仅作历史数据兜底。
   *    单位名可能是简称/旧名（真实库中存在这种脏数据），只看名称会把本单位用户误判为越界。
   *    unitId 若指向现存单位，按现存单位名判定；指向备份内新单位则按备份名判定；都找不到才拒绝，
   *    防止用「名称合法、id 冒用范围外单位」的方式绕过范围校验。 */
  const unitIdInRange = (id) => {
    if (!id) return false;
    if (curUnitNameById.has(id)) return inRange(curUnitNameById.get(id));
    if (backupUnitNameById.has(id)) return inRange(backupUnitNameById.get(id));
    return false;
  };
  const userUnitOk = (u) => (u && u.unitId ? unitIdInRange(u.unitId) : inRange(u && u.unit));
  inUsers.forEach((u) => {
    if (!u || !u.id || !u.username) return;
    // 备份里的系统管理员账号：写入阶段会为「非系统管理员操作者」跳过（防提权），
    // 因此不算越界、不整包拒绝 —— 兼容早期备份把 admin 一并导出的情况。
    if (String(u.role) === 'admin') return;
    if (!userUnitOk(u)) { bad.users++; return; }
    const cur = curUserById.get(u.id);
    if (cur && (String(cur.role) === 'admin' || !userUnitOk(cur))) { bad.users++; return; }
    // 同名不同 id 的账号不会被写入（restore 会跳过）；只在它是系统管理员时拦，避免误伤普通账号
    const clash = curUserByName.get(String(u.username));
    if (clash && clash.id !== u.id && String(clash.role) === 'admin') bad.users++;
  });

  /* 5. 报告参数：key 必须能解析到范围内的单位（解析不出的一律拒绝，避免覆盖别的单位的参数） */
  Object.keys(inParams).forEach((k) => {
    const nm = k.indexOf('v:') === 0
      ? k.slice(2)
      : (backupUnitNameById.get(k) || curUnitNameById.get(k) || '');
    if (!inRange(nm)) bad.reportParams++;
  });

  const total = bad.units + bad.assets + bad.images + bad.users + bad.reportParams;
  if (total > 0) {
    return {
      allowed: false,
      reason: `备份文件包含不在你管辖范围内（本单位及下级单位）的数据：单位 ${bad.units}、资产 ${bad.assets}、图片 ${bad.images}、用户 ${bad.users}、报告参数 ${bad.reportParams}。已整包拒绝，未写入或删除任何数据。`,
      bad, scopeLabel,
    };
  }
  return { allowed: true, reason: '', bad, scopeLabel };
}

/**
 * 恢复
 * @param {Object} user
 * @param {Object} payload 备份包
 * @param {Object} opt { mode: 'merge' | 'replace' }
 */
async function restore(user, payload, opt) {
  if (!canBackup(user)) throw err(403, '仅系统管理员或单位管理员可恢复数据');
  const mode = (opt && opt.mode) === 'replace' ? 'replace' : 'merge';
  const onProgress = typeof (opt && opt.onProgress) === 'function' ? opt.onProgress : null;
  const setProg = (frac, label) => { if (onProgress) onProgress(Math.max(0, Math.min(1, frac)), label); };
  const p = payload && typeof payload === 'object' ? payload : null;
  if (!p || p.format !== FORMAT) throw err(400, '这不是本系统的备份文件（格式标识不匹配）');
  if (Number(p.version || 0) > VERSION) throw err(400, `备份文件版本（${p.version}）高于当前系统（${VERSION}），请先升级系统`);

  const d = p.data || {};
  const isAdmin = org.isSysAdmin(user);
  const imagesExcluded = !!(p.options && p.options.images === false);

  /* ---- 1. 计算本次操作允许的写入范围 ---- */
  let allowedNames = null; // null = 不受限（系统管理员）
  if (!isAdmin) {
    const u = org.unitOfUser(user);
    if (!u) throw err(403, '当前账号未绑定所属单位，无法恢复数据');
    allowedNames = new Set(org.subtreeNames(u));
  }

  const inUnits = Array.isArray(d.units) ? d.units : [];
  const inAssets = Array.isArray(d.assets) ? d.assets : [];
  const inImages = Array.isArray(d.images) ? d.images : [];
  const inUsers = Array.isArray(d.users) ? d.users : [];
  const inParams = (d.reportParams && typeof d.reportParams === 'object') ? d.reportParams : {};
  // v2 ZIP 包带图片二进制；v1 纯 JSON 没有。覆盖模式下只有 v2 才允许删除磁盘图片，
  // 否则旧备份覆盖恢复会把图片删掉却无法写回。
  const pkgFiles = (opt && Array.isArray(opt.files)) ? opt.files : [];

  const backupIdToName = new Map();
  inUnits.forEach((u) => { if (u && u.id) backupIdToName.set(u.id, String(u.name || '')); });

  /* ---- 2. 越权校验：与恢复预览共用同一套规则，含范围外数据整包拒绝 ---- */
  setProg(0.03, '校验备份文件');
  const gate = await inspectRestore(user, p, opt);
  if (!gate.allowed) throw err(403, gate.reason);
  setProg(0.08, '校验通过');

  /* ---- 3. 覆盖模式：先清空范围内现有数据 ---- */
  const deleted = { assets: 0, images: 0, imageFiles: 0, users: 0, reportParams: 0 };
  const notes = [];
  if (mode === 'replace') {
    const scopeNames = allowedNames
      ? [...allowedNames]
      : (p.scope && !p.scope.all && Array.isArray(p.scope.unitNames) && p.scope.unitNames.length
        ? p.scope.unitNames
        : null); // null = 整库

    // 整库覆盖：必须保证备份里还有系统管理员账号，否则会把所有人都锁在门外
    if (!scopeNames && isAdmin) {
      const hasAdmin = inUsers.some((u) => u && u.role === 'admin');
      if (!hasAdmin) throw err(400, '整库覆盖要求备份文件中至少包含一个系统管理员账号，否则恢复后将无法登录');
    }

    // 3.1 资产 + 图片
    const targetNames = scopeNames || (inUnits.length ? inUnits.map((u) => String(u.name || '')) : null);
    if (targetNames === null) {
      const ids = await repo.assets.listIds(queryOf(null), null); // 先取 id，再删，否则图片清不掉
      deleted.images = ids.length ? await repo.images.removeByAssets(ids) : 0;
      if (pkgFiles.length) deleted.imageFiles = imgfs.removeAssetsFiles(ids); // v2 才清磁盘，避免留下孤儿文件
      deleted.assets = await repo.assets.removeByUnits(null);
    } else if (targetNames.length) {
      const ids = await repo.assets.listIds(queryOf(targetNames), null);
      deleted.images = ids.length ? await repo.images.removeByAssets(ids) : 0;
      if (pkgFiles.length) deleted.imageFiles = imgfs.removeAssetsFiles(ids);
      deleted.assets = await repo.assets.removeByUnits(targetNames);
    }

    // 3.2 用户（范围外的账号不动）
    const curUsers = await repo.users.list();
    const nameSet = targetNames ? new Set(targetNames) : null;
    const toDelete = curUsers.filter((u) => {
      if (String(u.role) === 'admin' && !isAdmin) return false; // 非管理员动不了系统管理员
      if (!nameSet) return true;
      return nameSet.has(String(u.unit || ''));
    });
    // 防锁死：会删掉当前登录账号、且备份里补不回来的，直接拒绝
    const selfWillGo = toDelete.some((u) => u.id === user.id);
    const selfInBackup = inUsers.some((u) => u && (u.id === user.id || u.username === user.username));
    if (selfWillGo && !selfInBackup) {
      throw err(400, '本次覆盖会删除你当前登录的账号，且备份文件中没有对应账号，已取消恢复');
    }
    for (const u of toDelete) {
      if (await repo.users.remove(u.id)) deleted.users++;
    }

    // 3.3 报告参数（只清范围内key）
    const curMap = (await repo.settings.get('reportUnits', {})) || {};
    const nextMap = {};
    Object.keys(curMap).forEach((k) => {
      const nm = k.indexOf('v:') === 0 ? k.slice(2) : (backupIdToName.get(k) || (org.unitById(k) || {}).name || '');
      if (nameSet && nm && nameSet.has(nm)) { deleted.reportParams++; return; }
      if (!nameSet && !nm) { deleted.reportParams++; return; }
      nextMap[k] = curMap[k];
    });
    await repo.settings.set('reportUnits', nextMap);

    notes.push('覆盖模式：单位只做新增与更新，未删除（避免误删不在备份中的下级单位）');
    if (!pkgFiles.length) notes.push(imagesExcluded
      ? '本次备份未包含房产图片，覆盖模式下保留本机现有图片文件（未删除）'
      : '旧版备份不含图片文件，覆盖模式下保留本机现有图片文件（未删除）');
  }

  setProg(0.15, '清理旧数据');
  /* ---- 4. 写入：单位 ---- */
  const stat = { units: 0, assets: 0, images: 0, imageFiles: 0, users: 0, reportParams: 0, map: 0 };
  const upd = { units: 0, assets: 0, images: 0, users: 0, reportParams: 0 };
  const skipped = { units: [], assets: [], users: [], images: [] };

  for (const u of inUnits) {
    if (!u || !u.id || !u.name) { skipped.units.push('缺少 id 或名称'); continue; }
    const cur = await repo.units.byId(u.id);
    const row = Object.assign({}, u);
    row.createdAt = row.createdAt || time.nowIso();
    if (cur) { await repo.units.update(u.id, row); upd.units++; } else { await repo.units.create(row); stat.units++; }
  }

  setProg(0.25, '写入单位');
  // 单位写完后刷新缓存与「单位名 → id」映射（资产/用户/报告参数都要用到）
  await orgcache.refresh();
  const curUnits = await repo.units.list();
  const nameToId = new Map();
  curUnits.forEach((u) => nameToId.set(String(u.name), u.id));
  const idToName = new Map();
  curUnits.forEach((u) => idToName.set(u.id, String(u.name)));

  /* ---- 5. 写入：资产（含地图标注） ---- */
  for (let i = 0; i < inAssets.length; i += CHUNK) {
    const part = inAssets.slice(i, i + CHUNK).filter((a) => a && a.id);
    if (!part.length) continue;
    setProg(0.25 + 0.4 * Math.min(1, (i + part.length) / Math.max(1, inAssets.length)), '写入资产');
    const exist = await existingIds(part.map((a) => a.id), async (ids) => (await repo.assets.byIds(ids)).map((a) => a.id));
    for (const a of part) {
      const row = Object.assign({}, a);
      const uid = nameToId.get(String(row.unit || ''));
      if (uid) row.unitId = uid;
      row.createdAt = row.createdAt || time.nowIso();
      row.updatedAt = row.updatedAt || row.createdAt;
      if (exist.has(a.id)) { await repo.assets.update(a.id, row); upd.assets++; } else { await repo.assets.create(row); stat.assets++; }
    }
  }

  /* ---- 6. 写入：图片元信息（只补不存在的，避免覆盖现有文件的元信息） ---- */
  const imgIds = inImages.map((x) => x && x.id).filter(Boolean);
  if (imgIds.length) {
    const known = new Set();
    const group = await repo.images.groupByAssetIds(inAssets.map((a) => a && a.id).filter(Boolean));
    Object.keys(group).forEach((k) => (group[k] || []).forEach((img) => known.add(img.id)));
    for (const img of inImages) {
      if (!img || !img.id || !img.assetId) { skipped.images.push('缺少 id 或资产 id'); continue; }
      if (known.has(img.id)) continue;
      await repo.images.add(Object.assign({}, img, { uploadedAt: img.uploadedAt || time.nowIso() }));
      stat.images++;
    }
  }

  setProg(0.70, '写入图片元信息');
  /* ---- 6.5 写入：图片二进制文件（元信息 + 文件一起恢复） ---- */
  const expected = new Set();
  inImages.forEach((img) => {
    if (img && img.assetId && img.file) expected.add(`images/${img.assetId}/${img.file}`);
  });
  for (let fi = 0; fi < pkgFiles.length; fi++) {
    const f = pkgFiles[fi];
    if (!f || !expected.has(String(f.name || ''))) continue; // 只写备份元信息登记过的文件
    try {
      // 新路径：从磁盘 zip 按需读单张（不整包进内存）；旧路径：直接用内存里的 buf
      const buf = (typeof opt.readFile === 'function')
        ? await opt.readFile(f.name)
        : f.buf;
      if (imgfs.writeFromBackup(f.name, buf)) stat.imageFiles++;
    } catch (e) { skipped.images.push(`图片文件写入失败：${f.name}`); }
    setProg(0.70 + 0.15 * ((fi + 1) / Math.max(1, pkgFiles.length)), '写入图片文件');
  }
  if (imagesExcluded) {
    notes.push('该备份导出时选择了「不含房产图片」，未改动本机现有图片及图片记录');
  } else if (!pkgFiles.length && inImages.length) {
    notes.push('该备份是旧版 JSON 格式（不含图片二进制），未改动本机现有图片文件');
  } else if (expected.size > stat.imageFiles) {
    notes.push(`备份含 ${expected.size} 张图片元信息，成功写回 ${stat.imageFiles} 个文件（备份时磁盘缺文件的不会写回）`);
  }

  /* ---- 7. 写入：用户（含密码 salt/hash） ---- */
  const curUsers = await repo.users.list();
  const byIdSet = new Set(curUsers.map((u) => u.id));
  const byName = new Map();
  curUsers.forEach((u) => byName.set(String(u.username), u));
  for (const u of inUsers) {
    if (!u || !u.id || !u.username) { skipped.users.push('缺少 id 或用户名'); continue; }
    // 非系统管理员恢复时不得写入/覆盖任何系统管理员账号（防提权）；整库恢复仍由系统管理员自行完成
    if (!isAdmin && String(u.role) === 'admin') { skipped.users.push(`${u.username}（系统管理员账号，仅系统管理员可恢复）`); continue; }
    const row = Object.assign({}, u);
    // 以备份内的 unitId 为权威（当前库仍有该单位时）；仅历史无 id 数据才按名称重映射。
    // 否则「unit 是简称/旧名」的用户会被错误挂到同名单位，甚至挂到范围外。
    const uid = (row.unitId && idToName.has(row.unitId))
      ? row.unitId
      : nameToId.get(String(row.unit || ''));
    if (uid) row.unitId = uid;
    row.createdAt = row.createdAt || time.nowIso();
    if (!row.salt || !row.hash) {
      // 备份里没有密码（极端情况）：保留现有账号的密码，避免导入一堆登不进去的账号
      const cur = byIdSet.has(u.id) ? curUsers.find((x) => x.id === u.id) : byName.get(String(u.username));
      if (cur && cur.salt && cur.hash) { row.salt = cur.salt; row.hash = cur.hash; }
      else { skipped.users.push(`${u.username}（备份缺少密码信息）`); continue; }
    }
    if (byIdSet.has(u.id)) { await repo.users.update(u.id, row); upd.users++; continue; }
    const clash = byName.get(String(u.username));
    if (clash && clash.id !== u.id) { skipped.users.push(`${u.username}（同名账号已存在）`); continue; }
    await repo.users.create(row);
    byIdSet.add(u.id);
    byName.set(String(u.username), row);
    stat.users++;
  }

  setProg(0.90, '写入用户');
  /* ---- 8. 写入：分析报告参数（key 可能是旧单位 id，按名称重映射到现 id） ---- */
  const keyNames = Object.keys(inParams);
  if (keyNames.length) {
    const curMap = (await repo.settings.get('reportUnits', {})) || {};
    keyNames.forEach((k) => {
      let nk = k;
      if (k.indexOf('v:') !== 0) {
        const nm = backupIdToName.get(k) || idToName.get(k) || '';
        if (nm && nameToId.get(nm)) nk = nameToId.get(nm);
      }
      if (curMap[nk] && JSON.stringify(curMap[nk]) === JSON.stringify(inParams[k])) { upd.reportParams++; return; }
      if (curMap[nk]) upd.reportParams++; else stat.reportParams++;
      curMap[nk] = inParams[k];
    });
    await repo.settings.set('reportUnits', curMap);
  }

  /* ---- 9. 地图配置（仅系统管理员） ---- */
  if (isAdmin && d.map && typeof d.map === 'object') {
    await mapcfg.set({ provider: d.map.provider, keys: d.map.keys, center: d.map.center });
    stat.map = 1;
  } else if (d.map && !isAdmin) {
    notes.push('备份含地图服务配置，但仅系统管理员可恢复该项，已跳过');
  }

  setProg(0.98, '写入报告参数');
  await orgcache.refresh();
  setProg(1, '完成');

  const totalSkipped = skipped.units.length + skipped.assets.length + skipped.users.length + skipped.images.length;
  const summary = `新增 单位${stat.units}/资产${stat.assets}/图片${stat.images}/图片文件${stat.imageFiles}/用户${stat.users}/参数${stat.reportParams}`
    + `，更新 单位${upd.units}/资产${upd.assets}/用户${upd.users}`
    + (deleted.assets || deleted.users ? `，删除 资产${deleted.assets}/图片${deleted.images}/图片文件${deleted.imageFiles}/用户${deleted.users}` : '')
    + (totalSkipped ? `，跳过 ${totalSkipped} 条` : '');

  return {
    ok: true,
    mode,
    scopeLabel: (p.scope && p.scope.label) || (p.scope && p.scope.unit) || '全部单位',
    exportedAt: p.exportedAt || '',
    inserted: stat,
    updated: upd,
    deleted,
    skipped,
    notes,
    summary,
  };
}

/* --------------------- 分块恢复：上传会话 + 后台写入任务 --------------------- */
// 与离线地图导入同款状态机：大包分块落盘，不把整包 base64 一次性塞进内存/单个请求；
// finish 后立即返回，restore() 通过 onProgress 回报阶段进度，前端轮询 state 显示进度条。

function restoreState() {
  const j = restoreJob;
  if (!j) return { running: false, phase: '', uploaded: 0, total: 0, frac: 0, label: '', error: '', summary: '' };
  return {
    running: j.running, phase: j.phase, uploaded: j.uploaded, total: j.total,
    frac: j.frac || 0, label: j.label || '', error: j.error || '',
    summary: j.result ? j.result.summary : '',
    result: j.result || null,
    startedAt: j.startedAt, finishedAt: j.finishedAt || '',
  };
}

function beginRestore(total, name, user) {
  // 上一次只是「选了文件 / 预览过」但没点开始恢复，会话仍停在 uploading 阶段，
  // 此时重新选择文件应自动作废旧会话，而不是把用户锁死到只能重启服务。
  if (restoreJob && restoreJob.running) {
    if (restoreJob.phase === 'uploading') {
      const old = restoreJob;
      restoreJob = null;
      try { if (old.tmp && fs.existsSync(old.tmp)) fs.unlinkSync(old.tmp); } catch (e) { /* 忽略 */ }
    } else {
      throw err(409, '已有恢复任务正在进行，请稍候');
    }
  }
  if (!canBackup(user)) throw err(403, '仅系统管理员或单位管理员可恢复数据');
  const n = Number(total);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_UPLOAD_BYTES) throw err(400, `备份文件大小不合法或超过 ${MAX_UPLOAD_LABEL}`);
  fs.mkdirSync(RESTORE_TMP, { recursive: true });
  // 清理上次异常中断留下的超过 1 小时的临时包
  try {
    fs.readdirSync(RESTORE_TMP).filter((x) => /^upload-.*\.bin$/.test(x)).forEach((x) => {
      const p = path.join(RESTORE_TMP, x);
      if (Date.now() - fs.statSync(p).mtimeMs > 3600000) fs.unlinkSync(p);
    });
  } catch (e) { /* 清理失败不影响本次恢复 */ }
  restoreJob = {
    id: process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    running: true, phase: 'uploading', uploaded: 0, total: n,
    name: String(name || 'backup.zip'), frac: 0, label: '',
    error: '', result: null, user,
    tmp: path.join(RESTORE_TMP, 'upload-' + process.pid + '-' + Date.now() + '.bin'),
    startedAt: time.nowIso(), finishedAt: '',
  };
  return { id: restoreJob.id };
}

async function appendRestoreChunk(id, content) {
  const j = restoreJob;
  if (!j || j.id !== id || !j.running || j.phase !== 'uploading') throw err(409, '恢复会话已失效，请重新选择文件');
  let buf;
  try { buf = Buffer.from(String(content || '').replace(/^data:[^,]*?,/, ''), 'base64'); }
  catch (e) { throw err(400, '数据块解析失败'); }
  if (!buf.length || buf.length > 8 * 1024 * 1024) throw err(400, '数据块大小不合法');
  if (j.uploaded + buf.length > MAX_UPLOAD_BYTES) throw err(400, `备份文件超过 ${MAX_UPLOAD_LABEL} 限制`);
  await fs.promises.appendFile(j.tmp, buf);
  j.uploaded += buf.length;
  return { uploaded: j.uploaded, total: j.total };
}

/** 上传完成后预览：只解析与越权校验，不写库（与 /api/restore/preview 同一套规则） */
async function restorePreview(id) {
  const j = restoreJob;
  if (!j || j.id !== id || !j.running || j.phase !== 'uploading') throw err(409, '恢复会话已失效，请重新选择文件');
  if (j.uploaded !== j.total) throw err(400, '备份文件未上传完整，请重新选择文件');
  let pkg;
  try {
    pkg = await openUploadedPackage(j.tmp);
    const { payload, files, zip } = pkg;
    if (!payload || payload.format !== FORMAT) throw err(400, '这不是本系统的备份文件（格式标识不匹配）');
    const gate = await inspectRestore(j.user, payload, { files });
    return {
      format: payload.format, version: payload.version || 1,
      exportedAt: payload.exportedAt || '', exportedBy: payload.exportedBy || '',
      options: payload.options || {},
      scope: payload.scope || {}, counts: payload.counts || {}, imageFiles: files.length, zip,
      allowed: gate.allowed, reason: gate.reason, bad: gate.bad, scopeLabel: gate.scopeLabel,
    };
  } finally {
    if (pkg && typeof pkg.close === 'function') await pkg.close();
  }
}

/** 启动后台恢复，立即返回；前端轮询 restoreState() 显示 60–100% 段进度 */
function finishRestore(id, mode, onDone) {
  const j = restoreJob;
  if (!j || j.id !== id || !j.running || j.phase !== 'uploading') throw err(409, '恢复会话已失效，请重新选择文件');
  if (j.uploaded !== j.total) throw err(400, '备份文件未上传完整，请重新选择文件');
  j.phase = 'restoring';
  j.mode = mode === 'replace' ? 'replace' : 'merge';
  j.frac = 0; j.label = '准备恢复';
  // 状态收尾放在删临时文件之后，避免前端看到 done 时临时包还在
  setImmediate(async () => {
    let pkg;
    try {
      pkg = await openUploadedPackage(j.tmp);
      const { payload, files, readFile } = pkg;
      const r = await restore(j.user, payload, {
        mode: j.mode, files, readFile,
        onProgress: (frac, label) => { j.frac = frac; j.label = label; },
      });
      j.result = r;
      j.frac = 1; j.label = '完成';
      if (typeof onDone === 'function') {
        try { await onDone(r, j); } catch (e) { /* 记日志失败不影响恢复结果 */ }
      }
      j.phase = 'done'; j.running = false;
    } catch (e) {
      j.error = e && e.message ? e.message : String(e);
      j.phase = 'error'; j.running = false;
    } finally {
      if (pkg && typeof pkg.close === 'function') { try { await pkg.close(); } catch (e) { /* 忽略 */ } }
      j.finishedAt = time.nowIso();
      try { if (fs.existsSync(j.tmp)) fs.unlinkSync(j.tmp); } catch (e) { /* 临时文件清理失败可忽略 */ }
    }
  });
  return { started: true, id: j.id };
}

function abortRestore(id) {
  const j = restoreJob;
  if (!j || j.id !== id) return { ok: false };
  if (j.phase === 'restoring') throw err(409, '恢复已开始，无法取消');
  j.running = false; j.phase = 'aborted';
  try { if (fs.existsSync(j.tmp)) fs.unlinkSync(j.tmp); } catch (e) { /* 忽略 */ }
  return { ok: true };
}

module.exports = {
  FORMAT, VERSION, ALL, BACKUP_JSON,
  canBackup, resolveScope, build, buildPackageEntries, buildPackage, parsePackage, inspectRestore, restore,
  openPackageFromDisk, openUploadedPackage,
  restoreState, beginRestore, appendRestoreChunk, restorePreview, finishRestore, abortRestore,
};
