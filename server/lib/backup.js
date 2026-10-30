'use strict';
/**
 * backup —— 数据备份与恢复（系统设置 → 数据备份与恢复）
 *
 * 一、备份范围
 *   每个单位只能备份「本单位 + 全部下级单位」的数据；系统管理员额外可以备份整库。
 *   备份内容固定为 6 类（块 data 下）：
 *     units        单位信息（含层级 parent）
 *     assets       资产台账全字段（含 lng/lat/polygon/geo_* —— 即地图标注信息）
 *     images       房产图片元信息（**二进制文件不进备份**，需单独拷贝 data/images/）
 *     users        用户信息与密码（salt + hash 原样导出，恢复后可用原密码登录）
 *     reportParams 分析报告参数（settings.reportUnits 中落在范围内的条目）
 *     map          地图服务配置（服务商 / 密钥 / 默认视野；仅系统管理员）
 *
 * 二、恢复模式
 *   merge   合并（默认）：按 id 覆盖写入，范围内已有的、备份里没有的数据保留。
 *   replace 覆盖：先清空范围内现有的资产 / 图片 / 用户 / 报告参数，再写入备份内容。
 *            **单位只做新增与更新，不删除** —— 删单位会让不在备份里的下级单位失去归属。
 *
 * 三、安全约束
 *   1. 非系统管理员只能恢复「本单位 + 全部下级」范围内的数据，越权数据一律拒绝（不半写）；
 *   2. 覆盖模式若会删掉当前登录账号、而备份里又没有同名同 id 的账号，直接拒绝（防锁死）；
 *   3. 整库覆盖要求备份里至少有一个系统管理员账号，否则拒绝。
 */
const repo = require('./repo.js');
const org = require('./org.js');
const time = require('./time.js');
const mapcfg = require('./mapconfig.js');
const orgcache = require('./orgcache.js');

const FORMAT = 'estate-backup';
const VERSION = 1;
const ALL = '__all__';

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
 */
async function build(user, unitParam) {
  if (!canBackup(user)) throw err(403, '仅系统管理员或单位管理员可备份数据');
  const scope = await resolveScope(user, unitParam);
  const isAdmin = org.isSysAdmin(user);

  /* 单位 */
  const allUnits = await repo.units.list();
  const units = scope.all
    ? allUnits
    : allUnits.filter((u) => scope.units.some((x) => x.id === u.id));

  /* 资产（含地图标注字段） */
  const assets = await repo.assets.listAll(queryOf(scope.names), org.unitScope(user));

  /* 图片元信息 */
  const assetIds = assets.map((a) => a.id);
  const grouped = assetIds.length ? await repo.images.groupByAssetIds(assetIds) : {};
  const images = [];
  Object.keys(grouped).forEach((k) => (grouped[k] || []).forEach((img) => images.push(img)));

  /* 用户（含 salt / hash） */
  const allUsers = await repo.users.list();
  const unitIds = new Set(units.map((u) => u.id));
  const names = new Set(units.map((u) => u.name));
  const users = scope.all
    ? allUsers
    : allUsers.filter((u) => (u.unitId && unitIds.has(u.unitId)) || names.has(String(u.unit || '')));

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
      users: users.length,
      reportParams: Object.keys(reportParams).length,
      map: map ? 1 : 0,
    },
    data: { units, assets, images, users, reportParams, map },
  };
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
 * 恢复
 * @param {Object} user
 * @param {Object} payload 备份包
 * @param {Object} opt { mode: 'merge' | 'replace' }
 */
async function restore(user, payload, opt) {
  if (!canBackup(user)) throw err(403, '仅系统管理员或单位管理员可恢复数据');
  const mode = (opt && opt.mode) === 'replace' ? 'replace' : 'merge';
  const p = payload && typeof payload === 'object' ? payload : null;
  if (!p || p.format !== FORMAT) throw err(400, '这不是本系统的备份文件（格式标识不匹配）');
  if (Number(p.version || 0) > VERSION) throw err(400, `备份文件版本（${p.version}）高于当前系统（${VERSION}），请先升级系统`);

  const d = p.data || {};
  const isAdmin = org.isSysAdmin(user);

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

  const backupIdToName = new Map();
  inUnits.forEach((u) => { if (u && u.id) backupIdToName.set(u.id, String(u.name || '')); });

  /* ---- 2. 越权校验（有越权数据就整包拒绝，避免写一半） ---- */
  if (allowedNames) {
    const bad = { units: 0, assets: 0, users: 0, reportParams: 0 };
    inUnits.forEach((u) => { if (!allowedNames.has(String((u && u.name) || ''))) bad.units++; });
    inAssets.forEach((a) => { if (!allowedNames.has(String((a && a.unit) || ''))) bad.assets++; });
    inUsers.forEach((u) => {
      const nm = String((u && u.unit) || '');
      if (!nm) return; // 未绑定单位的历史账号，随单位一起处理
      if (!allowedNames.has(nm)) bad.users++;
    });
    Object.keys(inParams).forEach((k) => {
      const nm = k.indexOf('v:') === 0 ? k.slice(2) : (backupIdToName.get(k) || '');
      if (nm && !allowedNames.has(nm)) bad.reportParams++;
    });
    const total = bad.units + bad.assets + bad.users + bad.reportParams;
    if (total > 0) {
      throw err(403, `备份文件包含不在你管辖范围内的数据（单位 ${bad.units}、资产 ${bad.assets}、用户 ${bad.users}、报告参数 ${bad.reportParams}），无法恢复`);
    }
  }

  /* ---- 3. 覆盖模式：先清空范围内现有数据 ---- */
  const deleted = { assets: 0, images: 0, users: 0, reportParams: 0 };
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
      deleted.assets = await repo.assets.removeByUnits(null);
    } else if (targetNames.length) {
      const ids = await repo.assets.listIds(queryOf(targetNames), null);
      deleted.images = ids.length ? await repo.images.removeByAssets(ids) : 0;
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
  }

  /* ---- 4. 写入：单位 ---- */
  const stat = { units: 0, assets: 0, images: 0, users: 0, reportParams: 0, map: 0 };
  const upd = { units: 0, assets: 0, images: 0, users: 0, reportParams: 0 };
  const skipped = { units: [], assets: [], users: [], images: [] };

  for (const u of inUnits) {
    if (!u || !u.id || !u.name) { skipped.units.push('缺少 id 或名称'); continue; }
    const cur = await repo.units.byId(u.id);
    const row = Object.assign({}, u);
    row.createdAt = row.createdAt || time.nowIso();
    if (cur) { await repo.units.update(u.id, row); upd.units++; } else { await repo.units.create(row); stat.units++; }
  }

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

  /* ---- 7. 写入：用户（含密码 salt/hash） ---- */
  const curUsers = await repo.users.list();
  const byIdSet = new Set(curUsers.map((u) => u.id));
  const byName = new Map();
  curUsers.forEach((u) => byName.set(String(u.username), u));
  for (const u of inUsers) {
    if (!u || !u.id || !u.username) { skipped.users.push('缺少 id 或用户名'); continue; }
    const row = Object.assign({}, u);
    const uid = nameToId.get(String(row.unit || ''));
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

  await orgcache.refresh();

  const totalSkipped = skipped.units.length + skipped.assets.length + skipped.users.length + skipped.images.length;
  const summary = `新增 单位${stat.units}/资产${stat.assets}/图片${stat.images}/用户${stat.users}/参数${stat.reportParams}`
    + `，更新 单位${upd.units}/资产${upd.assets}/用户${upd.users}`
    + (deleted.assets || deleted.users ? `，删除 资产${deleted.assets}/图片${deleted.images}/用户${deleted.users}` : '')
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

module.exports = {
  FORMAT, VERSION, ALL,
  canBackup, resolveScope, build, restore,
};
