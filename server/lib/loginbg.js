'use strict';
/**
 * loginbg —— 登录界面背景图片（系统管理员可在「系统设置」更换）。
 *
 * · 自定义图片只落在 data/login-bg.<ext>：不进仓库、不预置安装包、不随数据备份迁移；
 *   元数据（文件名 / 类型 / 大小 / 时间 / 操作人）存 settings.loginBg。
 * · 未上传或自定义文件失效时，回退到内置 web/login-bg.jpg。
 * · 文件名一律由图片魔数推导，绝不采用用户上传的文件名，杜绝路径穿越与伪装文件。
 * · LOGINBG_DIR 仅用于隔离回归测试，生产不设置。
 */
const fs = require('fs');
const path = require('path');
const repo = require('./repo.js');
const time = require('./time.js');

const ROOT = path.join(__dirname, '..', '..');
const DATA_DIR = process.env.LOGINBG_DIR || path.join(ROOT, 'data');
const DEFAULT_FILE = path.join(ROOT, 'web', 'login-bg.jpg');
const KEY = 'loginBg';
const MAX_SIZE = 5 * 1024 * 1024;
const PREFIX = 'login-bg.';

const KINDS = [
  { mime: 'image/jpeg', ext: 'jpg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  {
    mime: 'image/png', ext: 'png',
    test: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a,
  },
  {
    mime: 'image/gif', ext: 'gif',
    test: (b) => b.length > 6 && (b.toString('ascii', 0, 6) === 'GIF87a' || b.toString('ascii', 0, 6) === 'GIF89a'),
  },
  {
    mime: 'image/webp', ext: 'webp',
    test: (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  },
];

function sniff(buf) {
  return KINDS.find((k) => k.test(buf)) || null;
}
function cleanName(name) {
  return String(name || '').replace(/[\\/\r\n\t]/g, '_').slice(0, 120) || 'background';
}
function fullPath(file) {
  // 只接受本模块生成的纯文件名，任何路径分隔都视为无效
  const f = String(file || '');
  if (!f || f !== path.basename(f) || !f.startsWith(PREFIX)) return null;
  return path.join(DATA_DIR, f);
}

/** 当前有效的自定义背景元数据（含绝对路径），无/失效返回 null */
async function meta() {
  let m = null;
  try { m = await repo.settings.get(KEY, null); } catch (e) { return null; }
  if (!m || typeof m !== 'object' || !m.file || !m.mime) return null;
  const f = fullPath(m.file);
  if (!f) return null;
  try {
    const buf = await fs.promises.readFile(f);
    const k = sniff(buf);
    if (!k || k.mime !== m.mime) return null;
    return Object.assign({}, m, { file: f });
  } catch (e) { return null; }
}

/** 供管理接口展示的公开元数据（不含服务器绝对路径） */
async function info() {
  const m = await meta();
  const pub = m ? {
    name: m.name, mime: m.mime, size: m.size, updatedAt: m.updatedAt, by: m.by || '',
  } : null;
  return {
    custom: !!m, info: pub,
    maxSize: MAX_SIZE,
    allowed: KINDS.map((k) => k.mime),
  };
}

/** 登录页取图：自定义优先，否则内置。返回 {buf, mime, custom} 或 null */
async function readImage() {
  const m = await meta();
  if (m) {
    try {
      const buf = await fs.promises.readFile(m.file);
      if (buf.length) return { buf, mime: m.mime, custom: true };
    } catch (e) { /* 文件被删/损坏则回退内置 */ }
  }
  try {
    const buf = await fs.promises.readFile(DEFAULT_FILE);
    return { buf, mime: 'image/jpeg', custom: false };
  } catch (e) { return null; }
}

/** 校验并保存自定义背景；原子替换，成功后清理其它格式的旧图 */
async function save(buf, name, by) {
  if (!Buffer.isBuffer(buf) || !buf.length) throw new Error('没有收到图片内容');
  if (buf.length > MAX_SIZE) {
    throw new Error(`图片不能超过 ${MAX_SIZE / 1024 / 1024}MB（当前 ${(buf.length / 1024 / 1024).toFixed(2)}MB）`);
  }
  const kind = sniff(buf);
  if (!kind) throw new Error('只支持 JPG / PNG / WebP / GIF 图片');

  await fs.promises.mkdir(DATA_DIR, { recursive: true });
  const file = PREFIX + kind.ext;
  const tmp = path.join(DATA_DIR, file + '.tmp');
  await fs.promises.writeFile(tmp, buf);
  await fs.promises.rename(tmp, path.join(DATA_DIR, file));
  for (const k of KINDS) {
    if (k.ext === kind.ext) continue;
    try { await fs.promises.unlink(path.join(DATA_DIR, PREFIX + k.ext)); } catch (e) { /* 不存在则忽略 */ }
  }

  const rec = {
    file, mime: kind.mime, size: buf.length,
    name: cleanName(name), updatedAt: time.nowIso(), by: String(by || ''),
  };
  await repo.settings.set(KEY, rec);
  return rec;
}

/** 恢复系统默认背景：删除自定义图片并清空元数据 */
async function reset() {
  for (const k of KINDS) {
    try { await fs.promises.unlink(path.join(DATA_DIR, PREFIX + k.ext)); } catch (e) { /* 忽略 */ }
    try { await fs.promises.unlink(path.join(DATA_DIR, PREFIX + k.ext + '.tmp')); } catch (e) { /* 忽略 */ }
  }
  await repo.settings.set(KEY, null);
}

module.exports = { MAX_SIZE, KINDS, save, reset, readImage, info, meta, sniff };
