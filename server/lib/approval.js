'use strict';
/**
 * 资产变更审批（下级单位 → 上级单位管理员 / 系统管理员）
 *
 * 受管控的变更：删除资产、修改「当前使用状态 / 资产分类 / 资产用途 / 是否有产权」。
 * 下级单位提交时不直接改库，先落一张申请单并上传要件（会议纪要/请示/批复/协议/产权证书等）；
 * 台账把该资产紫色高亮置顶，看板「数据变化」展示待审批内容与资料；
 * 审批通过后由本模块把变更落到 assets 表，拒绝时把理由回写给下级单位。
 *
 * 设计约束：
 *   · 二进制附件落 data/change-files/<申请单>/，库里只存元信息；
 *   · 申请单里的 changes 只保留白名单字段，审批执行时以库中当前资产为准重新做差异；
 *   · 所有 SQL 在 repo.js，本模块只做校验、权限、文件与业务编排。
 */
const fs = require('fs');
const path = require('path');
const mysqldb = require('./mysql.js');
const store = require('./store.js');
const repo = require('./repo.js');
const org = require('./org.js');
const schema = require('./schema.js');
const time = require('./time.js');
const images = require('./images.js');

/** 必须审批的四项关键字段（顺序即界面展示顺序） */
const PROTECTED = [
  { key: 'useStatus', label: '当前使用状态' },
  { key: 'category', label: '资产分类' },
  { key: 'purpose', label: '资产用途' },
  { key: 'hasTitle', label: '是否有产权' },
];
const ACTIONS = ['update', 'delete'];
const STATUSES = ['pending', 'approved', 'rejected'];
const STATUS_LABEL = { pending: '待审批', approved: '审批通过', rejected: '审批拒绝' };
/** 要件类型：前端提示 + 后端白名单，两处必须一致 */
const DOC_KINDS = ['党委会议纪要', '请示', '批复', '协议', '产权证书', '其他材料'];
const MAX_FILES = 10;
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const FILE_DIR = process.env.APPROVAL_FILE_DIR || path.join(store.DATA_DIR, 'change-files');
const ID_RE = /^[A-Za-z0-9_]+$/;

/** 允许的附件类型：扩展名 → 统一 mime / 文件头校验组 */
const EXT_META = {
  pdf: { mime: 'application/pdf', sniff: 'pdf' },
  jpg: { mime: 'image/jpeg', sniff: 'jpg' },
  jpeg: { mime: 'image/jpeg', sniff: 'jpg' },
  png: { mime: 'image/png', sniff: 'png' },
  gif: { mime: 'image/gif', sniff: 'gif' },
  webp: { mime: 'image/webp', sniff: 'webp' },
  doc: { mime: 'application/msword', sniff: 'ole' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', sniff: 'zip' },
  xls: { mime: 'application/vnd.ms-excel', sniff: 'ole' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', sniff: 'zip' },
};

/** 建表语句：与 tools/sql/schema.sql 保持一致。
 *  启动时幂等执行，老库升级只覆盖程序文件 + 重启也能用（不依赖 init-db.js）。 */
const DDL = [
  `CREATE TABLE IF NOT EXISTS \`change_requests\` (
    \`id\` VARCHAR(64) NOT NULL,
    \`asset_id\` VARCHAR(64) NOT NULL,
    \`unit\` VARCHAR(255) NOT NULL DEFAULT '',
    \`asset_no\` VARCHAR(128) NOT NULL DEFAULT '',
    \`asset_name\` VARCHAR(255) NOT NULL DEFAULT '',
    \`action\` VARCHAR(16) NOT NULL COMMENT 'update=修改, delete=删除',
    \`changes\` LONGTEXT NULL COMMENT 'JSON:[{key,label,from,to}]',
    \`note\` VARCHAR(1000) NOT NULL DEFAULT '' COMMENT '变更说明',
    \`status\` VARCHAR(16) NOT NULL DEFAULT 'pending',
    \`applicant_id\` VARCHAR(64) NOT NULL DEFAULT '',
    \`applicant\` VARCHAR(128) NOT NULL DEFAULT '',
    \`approver_id\` VARCHAR(64) NOT NULL DEFAULT '',
    \`approver\` VARCHAR(128) NOT NULL DEFAULT '',
    \`reason\` VARCHAR(1000) NOT NULL DEFAULT '' COMMENT '拒绝理由',
    \`created_at\` DATETIME NULL,
    \`decided_at\` DATETIME NULL,
    PRIMARY KEY (\`id\`),
    KEY \`idx_cr_status\` (\`status\`),
    KEY \`idx_cr_asset\` (\`asset_id\`),
    KEY \`idx_cr_unit\` (\`unit\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='资产变更审批申请'`,
  `CREATE TABLE IF NOT EXISTS \`change_request_files\` (
    \`id\` VARCHAR(64) NOT NULL,
    \`request_id\` VARCHAR(64) NOT NULL,
    \`kind\` VARCHAR(64) NOT NULL DEFAULT '其他材料',
    \`name\` VARCHAR(255) NOT NULL DEFAULT '',
    \`file\` VARCHAR(128) NOT NULL DEFAULT '',
    \`mime\` VARCHAR(128) NOT NULL DEFAULT '',
    \`size\` BIGINT NOT NULL DEFAULT 0,
    \`created_at\` DATETIME NULL,
    PRIMARY KEY (\`id\`),
    KEY \`idx_crf_req\` (\`request_id\`)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='资产变更审批要件'`,
];

async function ensureTables() {
  for (const sql of DDL) await mysqldb.exec(sql);
}

function norm(v) { return v === null || v === undefined ? '' : String(v); }

/**
 * 只比较四项受管控字段。
 * @param {object} before 当前库中资产
 * @param {object} after 表单提交值（camelCase）
 * @returns {Array<{key,label,from,to}>}
 */
function diff(before, after) {
  const out = [];
  for (const f of PROTECTED) {
    if (!after || !Object.prototype.hasOwnProperty.call(after, f.key)) continue;
    const to = schema.coerce(f.key, after[f.key]);
    const from = before ? before[f.key] : null;
    if (norm(from) !== norm(to)) out.push({ key: f.key, label: f.label, from: norm(from), to: norm(to) });
  }
  return out;
}

/** 受管控字段是否有变化（供 PUT 路由做服务端兜底拦截） */
function hasProtectedChange(before, body) { return diff(before, body).length > 0; }

/** 把申请单里保存的 changes 还原成可写回 assets 的 patch（仅白名单字段） */
function patchOf(changes) {
  const patch = {};
  for (const c of (Array.isArray(changes) ? changes : [])) {
    if (!c || !PROTECTED.some((f) => f.key === c.key)) continue;
    patch[c.key] = c.to === null || c.to === undefined ? null : String(c.to);
  }
  return patch;
}

/**
 * 审批权限：系统管理员全部可批；非系统管理员只有「上级单位管理员」可批——
 * 即角色为 unitadmin，且申请单位在其可见子树内、但不属于本单位（本单位只能提交）。
 */
function canApprove(me, request) {
  if (!me) return false;
  if (org.isSysAdmin(me)) return true;
  if (me.role !== 'unitadmin') return false;
  const unit = String((request && request.unit) || '');
  return org.canReadUnit(me, unit) && !org.canWriteUnit(me, unit);
}

/** 结合登录可见范围与看板当前单位，计算申请单可见单位集合；null=不限 */
function scopeUnits(me, unitParam) {
  let names = org.unitScope(me);
  const wanted = (Array.isArray(unitParam) ? unitParam : [unitParam]).filter((x) => x !== null && x !== undefined && String(x).trim()).map(String);
  if (wanted.length) {
    const expanded = new Set();
    wanted.forEach((n) => org.namesOfName(n).forEach((x) => expanded.add(x)));
    names = names ? new Set([...names].filter((n) => expanded.has(n))) : expanded;
  }
  if (!names) return null;                    // 系统管理员、未指定单位
  const list = [...names];
  return list.length ? list : [];             // 空数组 = 什么都看不到
}

/** 按文件头判定真实类型，不能只信前端传来的 mime */
function sniff(buf) {
  const b16 = buf.toString('latin1', 0, 16);
  if (b16.slice(0, 4) === '%PDF') return 'pdf';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 8 && b16.slice(0, 8) === '\x89PNG\r\n\x1a\n') return 'png';
  if (buf.length >= 6 && (b16.slice(0, 6) === 'GIF87a' || b16.slice(0, 6) === 'GIF89a')) return 'gif';
  if (buf.length >= 12 && b16.slice(0, 4) === 'RIFF' && b16.slice(8, 12) === 'WEBP') return 'webp';
  if (buf.length >= 4 && buf.slice(0, 4).toString('hex') === '504b0304') return 'zip';
  if (buf.length >= 8 && buf.slice(0, 8).toString('hex') === 'd0cf11e0a1b11ae1') return 'ole';
  return null;
}

/** 校验并解码上传要件，返回可直接落盘的元信息（不含路径） */
function decodeFiles(input) {
  const list = Array.isArray(input) ? input : [];
  if (!list.length) throw new Error('请至少上传一份要件材料（会议纪要/请示/批复/协议/产权证书等）');
  if (list.length > MAX_FILES) throw new Error(`最多上传 ${MAX_FILES} 份要件材料`);
  let total = 0;
  const out = [];
  for (const item of list) {
    const kind = DOC_KINDS.indexOf(String((item && item.kind) || '')) >= 0 ? String(item.kind) : '其他材料';
    let name = String((item && item.name) || '附件').replace(/^.*[\\\/]/, '').trim().slice(0, 120) || '附件';
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    const meta = EXT_META[ext];
    if (!meta) throw new Error(`「${name}」格式不支持，请上传 PDF / 图片 / Word / Excel 文件`);
    const raw = String((item && item.data) || '');
    const comma = raw.indexOf(',');
    const b64 = comma >= 0 && /^data:/i.test(raw) ? raw.slice(comma + 1) : raw;
    if (!b64 || !/^[A-Za-z0-9+/=\r\n]+$/.test(b64)) throw new Error(`「${name}」内容不是有效的文件数据`);
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) throw new Error(`「${name}」内容为空`);
    if (buf.length > MAX_FILE_BYTES) throw new Error(`「${name}」超过单份 ${MAX_FILE_BYTES / 1024 / 1024}MB 上限`);
    total += buf.length;
    if (total > MAX_TOTAL_BYTES) throw new Error(`要件材料总大小超过 ${MAX_TOTAL_BYTES / 1024 / 1024}MB，请压缩后再上传`);
    if (sniff(buf) !== meta.sniff) throw new Error(`「${name}」文件内容与扩展名不符，请确认文件未损坏`);
    out.push({
      id: '', kind, name: name.slice(0, dot), ext,
      file: '', mime: meta.mime, size: buf.length, buf, createdAt: time.nowIso(),
    });
  }
  return out;
}

/** 附件落盘 + 写库；失败时清理已写文件，避免留下孤儿文件 */
async function saveFiles(requestId, files) {
  if (!ID_RE.test(String(requestId))) throw new Error('申请单编号不合法');
  const dir = path.join(FILE_DIR, String(requestId));
  fs.mkdirSync(dir, { recursive: true });
  const done = [];
  try {
    for (const f of files) {
      f.id = await store.nextId('changefile');
      if (!ID_RE.test(f.id)) throw new Error('附件编号不合法');
      f.file = f.id + '.' + f.ext;
      fs.writeFileSync(path.join(dir, f.file), f.buf);
      done.push(f);
    }
    await repo.changeFiles.addMany(requestId, done);
  } catch (e) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    throw e;
  }
}

/** 输出给前端的申请单：changes/files 统一为数组，附中文状态与审批权限 */
function view(r, me) {
  if (!r) return null;
  let changes = r.changes;
  if (typeof changes === 'string') { try { changes = JSON.parse(changes); } catch (e) { changes = []; } }
  return {
    id: r.id, assetId: r.assetId, unit: r.unit, assetNo: r.assetNo, assetName: r.assetName,
    action: r.action, changes: Array.isArray(changes) ? changes : [], note: r.note || '',
    status: r.status, statusLabel: STATUS_LABEL[r.status] || r.status,
    applicant: r.applicant || '', applicantId: r.applicantId || '',
    approver: r.approver || '', reason: r.reason || '',
    createdAt: r.createdAt, decidedAt: r.decidedAt,
    files: (r.files || []).map((f) => ({
      id: f.id, kind: f.kind, name: f.name, mime: f.mime, size: f.size, createdAt: f.createdAt,
    })),
    canApprove: !!(me && r.status === 'pending' && canApprove(me, r)),
  };
}

/** 提交申请：不改动 assets，只落申请单和要件 */
async function submit(me, input) {
  if (!me) throw new Error('请先登录');
  if (org.isSysAdmin(me)) throw new Error('系统管理员可直接修改或删除资产，无需提交审批');
  const assetId = String((input && input.assetId) || '');
  const action = String((input && input.action) || '');
  if (ACTIONS.indexOf(action) < 0) throw new Error('变更类型不合法');
  const asset = await repo.assets.byId(assetId);
  if (!asset) throw new Error('资产不存在');
  if (!org.canWrite(me, asset)) throw new Error('只能对本单位资产提交变更申请');

  let changes = [];
  if (action === 'update') {
    const incoming = input && Array.isArray(input.changes) ? input.changes : [];
    const patch = {};
    for (const c of incoming) {
      if (!c || !PROTECTED.some((f) => f.key === c.key)) continue;
      if (!Object.prototype.hasOwnProperty.call(patch, c.key)) patch[c.key] = c.to;
    }
    // 以库里当前值为准重算差异，避免前端传入伪造的 from 或过期快照
    changes = diff(asset, patch);
    if (!changes.length) throw new Error('四项关键字段没有变化，无需提交审批');
  }
  const dup = await repo.changeRequests.pendingByAsset(assetId);
  if (dup.length) throw new Error('该资产已有待审批申请，请等待审批结果后再提交');

  const files = decodeFiles(input && input.files);
  const id = await store.nextId('change');
  const now = time.nowIso();
  const row = {
    id, assetId, unit: String(asset.unit || ''), assetNo: String(asset.assetNo || ''),
    assetName: String(asset.name || ''), action,
    changes: JSON.stringify(changes), note: String((input && input.note) || '').trim().slice(0, 1000),
    status: 'pending', applicantId: String(me.id || ''), applicant: String(me.name || me.username || ''),
    approverId: '', approver: '', reason: '', createdAt: now, decidedAt: null,
  };
  await saveFiles(id, files);
  await repo.changeRequests.create(row);
  await store.log(me, action === 'delete' ? '提交删除审批' : '提交变更审批',
    asset.name || asset.id,
    `${action === 'delete' ? '申请删除资产' : changes.map((c) => `${c.label}：${c.from || '空'}→${c.to || '空'}`).join('；')}｜要件 ${files.length} 份`);
  return view(Object.assign({}, row, { files }), me);
}

/** 列出当前可见范围的申请单（待审批优先）+ 各状态数量 */
async function list(me, params) {
  const units = scopeUnits(me, params && params.unit);
  if (Array.isArray(units) && !units.length) {
    return { rows: [], counts: { pending: 0, approved: 0, rejected: 0, all: 0 } };
  }
  const status = String((params && params.status) || '');
  const [rows, cnt] = await Promise.all([
    repo.changeRequests.list(units, STATUSES.indexOf(status) >= 0 ? status : '', 400),
    repo.changeRequests.counts(units),
  ]);
  const fileMap = rows.length ? await repo.changeFiles.ofRequests(rows.map((r) => r.id)) : {};
  const counts = Object.assign({ pending: 0, approved: 0, rejected: 0 }, cnt);
  counts.all = (counts.pending || 0) + (counts.approved || 0) + (counts.rejected || 0);
  return {
    rows: rows.map((r) => view(Object.assign({}, r, { files: fileMap[r.id] || [] }), me)),
    counts,
  };
}

/** 审批通过：把申请内容真正写回资产；拒绝：只记理由，不动资产 */
async function decide(me, id, decision, reason) {
  if (!me) throw new Error('请先登录');
  if (decision !== 'approve' && decision !== 'reject') throw new Error('审批操作不合法');
  const req = await repo.changeRequests.byId(id);
  if (!req) throw new Error('申请单不存在');
  if (req.status !== 'pending') throw new Error('该申请已处理，不能重复审批');
  if (!canApprove(me, req)) throw new Error('只有上级单位管理员或系统管理员可以审批');
  const who = String(me.name || me.username || '');
  const now = time.nowIso();

  if (decision === 'approve') {
    const asset = await repo.assets.byId(req.assetId);
    if (req.action === 'delete') {
      if (asset) {
        await repo.assets.remove(req.assetId);
        await images.removeAsset(req.assetId);
      }
    } else {
      if (!asset) throw new Error('资产已不存在，无法执行变更');
      const patch = patchOf(typeof req.changes === 'string' ? JSON.parse(req.changes || '[]') : req.changes);
      patch.updatedAt = now;
      patch.updatedBy = who;
      await repo.assets.update(req.assetId, patch);
    }
    await repo.changeRequests.decide(id, {
      status: 'approved', approverId: String(me.id || ''), approver: who, reason: '', decidedAt: now,
    });
    await store.log(me, '审批通过', req.assetName || req.assetId,
      `${req.action === 'delete' ? '删除资产' : '变更关键字段'}｜申请人 ${req.applicant || '-'}`);
  } else {
    const text = String(reason || '').trim().slice(0, 500);
    if (!text) throw new Error('拒绝时必须填写理由，便于下级单位查看');
    await repo.changeRequests.decide(id, {
      status: 'rejected', approverId: String(me.id || ''), approver: who, reason: text, decidedAt: now,
    });
    await store.log(me, '审批拒绝', req.assetName || req.assetId, `申请人 ${req.applicant || '-'}｜理由：${text}`);
  }
  const next = await repo.changeRequests.byId(id);
  return view(Object.assign({}, next, { files: await repo.changeFiles.ofRequest(id) }), me);
}

/** 当前页资产 → 待审批标记（台账紫色高亮 + 置顶由 buildOrder 完成） */
async function pendingAssetMap(assetIds) {
  const rows = await repo.changeRequests.pendingByAssets(assetIds || []);
  const map = {};
  for (const r of rows) {
    map[r.assetId] = { id: r.id, action: r.action, applicant: r.applicant || '', createdAt: r.createdAt };
  }
  return map;
}

/** 读取附件（含所属申请单，供路由做范围校验） */
async function fileOf(requestId, fileId) {
  if (!ID_RE.test(String(requestId)) || !ID_RE.test(String(fileId))) return null;
  const f = await repo.changeFiles.byId(requestId, fileId);
  if (!f) return null;
  const full = path.join(FILE_DIR, String(requestId), String(f.file));
  if (!full.startsWith(FILE_DIR) || !fs.existsSync(full)) return null;
  return { buf: fs.readFileSync(full), name: f.name, mime: f.mime };
}

module.exports = {
  PROTECTED, ACTIONS, STATUSES, STATUS_LABEL, DOC_KINDS,
  MAX_FILES, MAX_FILE_BYTES, MAX_TOTAL_BYTES, FILE_DIR,
  DDL, ensureTables, diff, hasProtectedChange, patchOf, canApprove, scopeUnits,
  decodeFiles, view, submit, list, decide, pendingAssetMap, fileOf,
};
