'use strict';
/**
 * offlinemap —— 本地离线地图数据包管理。
 *
 * 数据包放在 data/offline/<region>/（.gitignore 已排除，不随仓库 / 安装包分发）：
 *   manifest.json                     包信息（区域、范围、层级、瓦片矩形、片数、字节数）
 *   tiles/vec/<z>/<x>/<y>.png        底图瓦片（GCJ-02 / WebMercator / 256px）
 *
 * 下载由 tools/fetch-offline-map.js 子进程完成，本模块只负责状态、瓦片读取、
 * zip 导入导出与进度跟踪。所有路径都由纯数字坐标拼出，杜绝路径穿越。
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const { spawn } = require('child_process');
const writer = require('./xlsx-writer.js');
const xlsx = require('./xlsx.js');
const district = require('./district.js');
const zipStream = require('./zip-stream.js');
const zipReader = require('./zip-reader.js');

const ROOT = path.join(__dirname, '..', '..');
// 仅隔离回归测试用：正常启动始终落项目内 data/offline/
const BASE = process.env.WB_OFFLINE_DIR || path.join(ROOT, 'data', 'offline');
const REGION = 'chongqing';
const OUT = path.join(BASE, REGION);
const TILE_DIR = path.join(OUT, 'tiles', 'vec');
const SCRIPT = path.join(ROOT, 'tools', 'fetch-offline-map.js');

const TILE_NAME_RE = /^tiles\/vec\/([0-9]{1,2})\/([0-9]{1,7})\/([0-9]{1,7})\.png$/;
const MAX_IMPORT_BYTES = 512 * 1024 * 1024;
const MAX_IMPORT_FILES = 200000;
const BOUNDARY_FILE = 'districts.json';

let manifestCache = null;
let manifestMtime = 0;
let pingCache = { at: 0, online: null };
let job = null; // 当前下载任务
let importJob = null; // 当前分块导入任务

/* ------------------------------ 包信息 ------------------------------ */

function manifest() {
  const f = path.join(OUT, 'manifest.json');
  let st;
  try { st = fs.statSync(f); } catch (e) { return null; }
  if (manifestCache && manifestMtime === st.mtimeMs) return manifestCache;
  try {
    const j = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (!j || !Array.isArray(j.levels) || !j.tiles) return null;
    manifestCache = j;
    manifestMtime = st.mtimeMs;
    return j;
  } catch (e) { return null; }
}

function clearCache() { manifestCache = null; manifestMtime = 0; district.clearCache(); }

/** 公开给前端的最小信息（含每层的瓦片矩形，前端据此做父级瓦片放大） */
function publicInfo() {
  const m = manifest();
  if (!m) return { available: false, region: '重庆市', regionCode: '500000', center: { lat: 29.5889, lng: 106.5515, zoom: 12 }, bbox: [105.17, 28.10, 110.20, 32.22] };
  return {
    available: true,
    region: m.region || '重庆市',
    regionCode: m.regionCode || '500000',
    bbox: m.bbox,
    center: m.center,
    minZoom: m.minZoom,
    maxZoom: m.maxZoom,
    levels: m.levels.map((l) => ({ z: l.z, rects: l.rects })),
    tiles: m.tiles,
    bytes: m.bytes,
    generatedAt: m.generatedAt,
    profile: m.profile,
  };
}

/** 设置页完整状态 */
function status() {
  const m = manifest();
  const info = m ? {
    region: m.region, regionCode: m.regionCode, bbox: m.bbox, center: m.center,
    minZoom: m.minZoom, maxZoom: m.maxZoom, tiles: m.tiles, bytes: m.bytes,
    generatedAt: m.generatedAt, profile: m.profile, source: m.source, notice: m.notice,
    districtCount: (m.districts || []).length,
    boundary: district.status(),
    levels: m.levels.map((l) => ({ z: l.z, area: l.area, count: l.count })),
  } : null;
  return {
    available: !!m,
    info,
    dir: OUT,
    download: downloadState(),
  };
}

/* ------------------------------ 瓦片读取 ------------------------------ */

/** 校验坐标并拼出瓦片文件路径；非法坐标返回 null（防路径穿越 / SSRF） */
function tileFile(z, x, y) {
  const zz = Number(z), xx = Number(x), yy = Number(y);
  if (!Number.isInteger(zz) || !Number.isInteger(xx) || !Number.isInteger(yy)) return null;
  if (zz < 0 || zz > 20 || xx < 0 || yy < 0) return null;
  const n = Math.pow(2, zz);
  if (xx >= n || yy >= n) return null;
  return path.join(TILE_DIR, String(zz), String(xx), yy + '.png');
}

/** 异步读取：一屏几十片瓦片并发时不再用同步 IO 阻塞事件循环（含其它 API 响应） */
async function readTile(z, x, y) {
  const f = tileFile(z, x, y);
  if (!f) return null;
  try {
    const buf = await fs.promises.readFile(f);
    if (buf.length < 100 || buf[0] !== 0x89 || buf[1] !== 0x50) return null;
    return buf;
  } catch (e) { return null; }
}

/* ------------------------------ 在线可达性探测 ------------------------------ */

/** 服务端探测在线地图是否可达（收到任意 HTTP 响应即视为网络通），结果缓存 60s */
/** 瓦片代理连续取不到在线底图时，把探测结果标记为离线，促使自动降级 */
function markOffline() { pingCache = { at: Date.now(), online: false }; }
/** 管理员主动保存地图配置后清掉探测缓存，立即重新判断在线状态 */
function resetPing() { pingCache = { at: 0, online: null }; }

function ping() {
  return new Promise((resolve) => {
    // 在线时缓存 1 分钟；判定不通时缓存 2 分钟，避免纯内网部署每次请求都白等 2.5 秒
    const ttl = pingCache.online === false ? 120000 : 60000;
    if (pingCache.online !== null && Date.now() - pingCache.at < ttl) return resolve(pingCache.online);
    const done = (v) => { pingCache = { at: Date.now(), online: v }; resolve(v); };
    let settled = false;
    const req = https.get('https://map.qq.com/api/gljs?v=1.exp', { timeout: 2500 }, (res) => {
      res.resume();
      if (!settled) { settled = true; done(true); }
    });
    req.setTimeout(2500, () => { if (!settled) { settled = true; req.destroy(); done(false); } });
    req.on('timeout', () => { if (!settled) { settled = true; req.destroy(); done(false); } });
    req.on('error', () => { if (!settled) { settled = true; done(false); } });
  });
}

/* ------------------------------ 下载任务 ------------------------------ */

function downloadState() {
  if (!job) return { running: false, done: 0, total: 0, failed: 0, skipped: 0 };
  return {
    running: job.running,
    done: job.done, total: job.total, failed: job.failed, skipped: job.skipped,
    startedAt: job.startedAt, finishedAt: job.finishedAt,
    error: job.error || '', profile: job.profile || '', log: (job.log || []).slice(-6),
  };
}

/**
 * 启动 / 复用下载任务。重复调用时若正在跑则直接返回当前进度（幂等）。
 * @param {{profile?:string, concurrency?:number}} opts
 */
function startDownload(opts) {
  if (job && job.running) return downloadState();
  const o = opts || {};
  const profile = ['light', 'standard', 'full'].indexOf(o.profile) >= 0 ? o.profile : 'standard';
  const concurrency = Math.max(1, Math.min(16, Number(o.concurrency) || 6));
  if (!fs.existsSync(SCRIPT)) {
    return { running: false, error: '未找到下载脚本 tools/fetch-offline-map.js', done: 0, total: 0, failed: 0, skipped: 0 };
  }
  job = {
    running: true, done: 0, total: 0, failed: 0, skipped: 0,
    startedAt: new Date().toLocaleString('zh-CN', { hour12: false }), finishedAt: '',
    error: '', profile, log: [],
  };
  const child = spawn(process.execPath, [
    SCRIPT, '--profile', profile, '--concurrency', String(concurrency), '--out', OUT,
  ], { cwd: ROOT, windowsHide: true });
  job.child = child;

  let buf = '';
  const handle = (chunk) => {
    buf += chunk.toString('utf8');
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      if (line.startsWith('PROGRESS ')) {
        try {
          const p = JSON.parse(line.slice(9));
          job.done = p.done || 0; job.total = p.total || 0;
          job.failed = p.failed || 0; job.skipped = p.skipped || 0;
        } catch (e) { /* 忽略格式异常 */ }
      } else if (/^(完成|失败|下载失败)/.test(line) || /失败示例/.test(line)) {
        job.log.push(line.slice(0, 300));
      }
    }
  };
  child.stdout.on('data', handle);
  child.stderr.on('data', (c) => { job.log.push(String(c).trim().slice(0, 300)); });
  child.on('error', (e) => { job.running = false; job.error = e.message; job.finishedAt = new Date().toLocaleString('zh-CN', { hour12: false }); });
  child.on('close', (code) => {
    job.running = false;
    job.finishedAt = new Date().toLocaleString('zh-CN', { hour12: false });
    if (code !== 0 && !job.error) job.error = '下载进程退出码 ' + code;
    clearCache();
  });
  return downloadState();
}

function stopDownload() {
  if (job && job.running && job.child) {
    try { job.child.kill(); } catch (e) { /* 忽略 */ }
    job.running = false;
    job.error = '已手动停止';
    job.finishedAt = new Date().toLocaleString('zh-CN', { hour12: false });
    clearCache();
  }
  return downloadState();
}

/* ------------------------------ 导入 / 导出 ------------------------------ */

/**
 * 列出导出条目（只拼路径，不读文件内容）。
 * HTTP 导出走 exportEntries() + streamExport() 流式写出，避免把 1.9 万片瓦片
 * 一次性读进内存并同步阻塞事件循环（旧版 exportZip 会让整个系统短暂无响应）。
 */
function exportEntries() {
  const m = manifest();
  if (!m) throw new Error('本地还没有离线地图数据包，无法导出');
  if (!(m.tiles > 0)) throw new Error('离线包内没有可用瓦片');
  const entries = [{ name: 'manifest.json', file: path.join(OUT, 'manifest.json') }];
  // 行政区边界与瓦片一起导出，另一台内网机器导入后即可按经纬度统计区县
  const bd = path.join(OUT, BOUNDARY_FILE);
  if (fs.existsSync(bd)) entries.push({ name: BOUNDARY_FILE, file: bd });
  (m.levels || []).forEach((lv) => {
    (lv.rects || []).forEach(([x0, y0, x1, y1]) => {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const f = tileFile(lv.z, x, y);
          if (!f) continue;
          entries.push({
            name: 'tiles/vec/' + lv.z + '/' + x + '/' + y + '.png',
            file: f,
            minSize: 100,          // 与旧版一致：过小的文件视为坏片，导出时跳过
          });
        }
      }
    });
  });
  return entries;
}

/** 流式导出到已 writeHead 的响应；返回 { count, bytes } */
function streamExport(res, entries, opts) {
  return zipStream.writeZip(res, entries || exportEntries(), opts);
}

/** 【兼容保留】一次性生成 zip Buffer：仅适合小包 / 内部自检，HTTP 导出请勿使用 */
function exportZip() {
  const m = manifest();
  if (!m) throw new Error('本地还没有离线地图数据包，无法导出');
  const entries = [{ name: 'manifest.json', data: fs.readFileSync(path.join(OUT, 'manifest.json')) }];
  // 行政区边界与瓦片一起导出，另一台内网机器导入后即可按经纬度统计区县
  try {
    const b = fs.readFileSync(path.join(OUT, BOUNDARY_FILE));
    if (b.length > 20) entries.push({ name: BOUNDARY_FILE, data: b });
  } catch (e) { /* 旧包没有边界文件，保持兼容 */ }
  (m.levels || []).forEach((lv) => {
    (lv.rects || []).forEach(([x0, y0, x1, y1]) => {
      for (let y = y0; y <= y1; y++) {
        for (let x = x0; x <= x1; x++) {
          const f = tileFile(lv.z, x, y);
          try {
            const buf = fs.readFileSync(f);
            if (buf.length > 100) entries.push({ name: 'tiles/vec/' + lv.z + '/' + x + '/' + y + '.png', data: buf });
          } catch (e) { /* 缺片跳过 */ }
        }
      }
    });
  });
  if (entries.length <= 1) throw new Error('离线包内没有可用瓦片');
  return writer.buildZip(entries);
}

/**
 * 导入 zip（严格校验条目名、数量、总大小），成功后原子替换 manifest。
 * 返回 { tiles, bytes, manifest }
 */
function importZip(buf) {
  if (!Buffer.isBuffer(buf) || buf.length > MAX_IMPORT_BYTES) throw new Error('离线包过大或格式错误');
  const files = xlsx.readZip(buf);
  if (!files.has('manifest.json')) throw new Error('不是有效的离线地图数据包（缺 manifest.json）');
  let m;
  try { m = JSON.parse(xlsx.readEntry(buf, files.get('manifest.json')).toString('utf8')); }
  catch (e) { throw new Error('离线包 manifest.json 解析失败'); }
  if (!m || m.format !== 'wb-offline-map/1' || !Array.isArray(m.levels)) throw new Error('离线包版本不兼容');
  const names = [...files.keys()].filter((n) => TILE_NAME_RE.test(n));
  if (!names.length) throw new Error('离线包内没有瓦片');
  if (names.length > MAX_IMPORT_FILES) throw new Error('离线包瓦片数量超限');
  // 行政区边界文件：单独白名单校验，落盘后清缓存（旧包可以没有这个文件）
  const bEntry = files.get(BOUNDARY_FILE);
  if (bEntry) {
    let bd;
    try { bd = JSON.parse(xlsx.readEntry(buf, bEntry).toString('utf8')); }
    catch (e) { throw new Error('离线包行政区边界文件解析失败'); }
    if (!bd || bd.format !== district.FORMAT || !Array.isArray(bd.districts)) {
      throw new Error('离线包行政区边界文件版本不兼容');
    }
    fs.mkdirSync(OUT, { recursive: true });
    const tmp = path.join(OUT, BOUNDARY_FILE + '.tmp');
    fs.writeFileSync(tmp, JSON.stringify(bd, null, 2), 'utf8');
    fs.renameSync(tmp, path.join(OUT, BOUNDARY_FILE));
  }
  let bytes = 0;
  names.forEach((n) => {
    const mm = TILE_NAME_RE.exec(n);
    if (!tileFile(mm[1], mm[2], mm[3])) throw new Error('离线包含非法瓦片坐标：' + n);
  });
  fs.mkdirSync(TILE_DIR, { recursive: true });
  names.forEach((n) => {
    const mm = TILE_NAME_RE.exec(n);
    const data = xlsx.readEntry(buf, files.get(n));
    if (!(data.length > 100 && data[0] === 0x89 && data[1] === 0x50)) return;
    const f = tileFile(mm[1], mm[2], mm[3]);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, data);
    bytes += data.length;
  });
  m.tiles = names.length;
  m.bytes = bytes;
  m.importedAt = new Date().toLocaleString('zh-CN', { hour12: false });
  fs.writeFileSync(path.join(OUT, 'manifest.json'), JSON.stringify(m, null, 2), 'utf8');
  clearCache();
  return { tiles: m.tiles, bytes: m.bytes, manifest: m };
}

/* ---------------- 分块流式导入：大包不进内存、不阻塞事件循环 ---------------- */

function importState() {
  const j = importJob;
  if (!j) return { running: false, phase: '', uploaded: 0, total: 0, processed: 0, count: 0, tiles: 0, bytes: 0, error: '' };
  return {
    running: j.running, phase: j.phase, uploaded: j.uploaded, total: j.total,
    processed: j.processed, count: j.count, tiles: j.tiles, bytes: j.bytes,
    error: j.error || '', startedAt: j.startedAt, finishedAt: j.finishedAt || '',
  };
}

/** 开始一次导入会话：登记总大小、准备临时文件，不读任何内容 */
function beginImport(total) {
  if (importJob && importJob.running) throw new Error('已有导入任务正在进行，请稍候');
  const n = Number(total);
  if (!Number.isFinite(n) || n <= 0 || n > MAX_IMPORT_BYTES) throw new Error('离线包大小不合法或超过 512MB');
  fs.mkdirSync(BASE, { recursive: true });
  // 清理上次异常中断留下超过 1 小时的临时包
  try {
    fs.readdirSync(BASE).filter((x) => /^import-.*\.zip$/.test(x)).forEach((x) => {
      const p = path.join(BASE, x);
      if (Date.now() - fs.statSync(p).mtimeMs > 3600000) fs.unlinkSync(p);
    });
  } catch (e) { /* 清理失败不影响导入 */ }
  importJob = {
    id: process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8),
    running: true, phase: 'uploading', uploaded: 0, total: n,
    processed: 0, count: 0, tiles: 0, bytes: 0, ok: false, error: '',
    tmp: path.join(BASE, 'import-' + process.pid + '-' + Date.now() + '.zip'),
    startedAt: new Date().toLocaleString('zh-CN', { hour12: false }), finishedAt: '',
  };
  return { id: importJob.id };
}

/** 追加一个数据块（base64）；异步落盘，全程不把整包读进内存 */
async function appendImportChunk(id, content) {
  const j = importJob;
  if (!j || j.id !== id || !j.running || j.phase !== 'uploading') throw new Error('导入会话已失效，请重新选择文件');
  let buf;
  try { buf = Buffer.from(String(content || '').replace(/^data:[^,]*?,/, ''), 'base64'); }
  catch (e) { throw new Error('数据块解析失败'); }
  if (!buf.length || buf.length > 16 * 1024 * 1024) throw new Error('数据块大小不合法');
  if (j.uploaded + buf.length > MAX_IMPORT_BYTES) throw new Error('离线包超过 512MB 限制');
  await fs.promises.appendFile(j.tmp, buf);
  j.uploaded += buf.length;
  return { uploaded: j.uploaded, total: j.total };
}

/** 上传完毕：启动后台解压任务，立即返回，前端轮询 importState() 显示进度 */
function finishImport(id) {
  const j = importJob;
  if (!j || j.id !== id || !j.running) throw new Error('导入会话已失效，请重新选择文件');
  if (j.phase !== 'uploading') throw new Error('导入任务状态异常');
  if (j.uploaded !== j.total) throw new Error('数据包未上传完整，请重新选择文件');
  j.phase = 'extracting';
  // extractImport 内部已完整处理异常与状态收尾，这里只兜底意外情况
  extractImport(j).catch((e) => {
    j.error = e && e.message ? e.message : String(e);
    j.phase = 'error'; j.running = false;
  });
  return { started: true };
}

/** 从临时 zip 文件按偏移分批读取、异步写瓦片；每批让出事件循环 */
async function extractImport(j) {
  let z = null;
  try {
    z = await zipReader.open(j.tmp);
    const list = z.entries;
    if (list.length > MAX_IMPORT_FILES + 8) throw new Error('离线包条目数量超限');
    const byName = new Map(list.map((e) => [e.name, e]));
    const mEntry = byName.get('manifest.json');
    if (!mEntry) throw new Error('不是有效的离线地图数据包（缺 manifest.json）');
    let m;
    try { m = JSON.parse((await zipReader.read(z, mEntry)).toString('utf8')); }
    catch (e) { throw new Error('离线包 manifest.json 解析失败或校验不通过'); }
    if (!m || m.format !== 'wb-offline-map/1' || !Array.isArray(m.levels)) throw new Error('离线包版本不兼容');

    const tiles = list.filter((e) => TILE_NAME_RE.test(e.name));
    if (!tiles.length) throw new Error('离线包内没有瓦片');
    if (tiles.length > MAX_IMPORT_FILES) throw new Error('离线包瓦片数量超限');
    tiles.forEach((e) => {
      const mm = TILE_NAME_RE.exec(e.name);
      if (!tileFile(mm[1], mm[2], mm[3])) throw new Error('离线包含非法瓦片坐标：' + e.name);
    });
    const bEntry = byName.get(BOUNDARY_FILE);
    j.count = tiles.length + 1 + (bEntry ? 1 : 0);
    j.processed = 0;

    fs.mkdirSync(OUT, { recursive: true });
    if (bEntry) {
      let bd;
      try { bd = JSON.parse((await zipReader.read(z, bEntry)).toString('utf8')); }
      catch (e) { throw new Error('离线包行政区边界文件解析失败'); }
      if (!bd || bd.format !== district.FORMAT || !Array.isArray(bd.districts)) throw new Error('离线包行政区边界文件版本不兼容');
      const btmp = path.join(OUT, BOUNDARY_FILE + '.tmp');
      await fs.promises.writeFile(btmp, JSON.stringify(bd, null, 2), 'utf8');
      await fs.promises.rename(btmp, path.join(OUT, BOUNDARY_FILE));
      j.processed++;
    }

    const BATCH = 48; // 并发批次：16 时 2 万片写盘约 52 秒，加大可摊薄 IO 调度
    const dirs = new Set();
    let bytes = 0, written = 0;
    for (let i = 0; i < tiles.length; i += BATCH) {
      const batch = tiles.slice(i, i + BATCH);
      const nextPos = i + BATCH < tiles.length ? tiles[i + BATCH].localPos : z.cdOff;
      const items = await zipReader.readBatch(z, batch, nextPos);
      const jobs = [];
      const newDirs = new Set();
      for (const item of items) {
        const data = item.data;
        if (!(data && data.length > 100 && data[0] === 0x89 && data[1] === 0x50)) { j.processed++; continue; }
        const mm = TILE_NAME_RE.exec(item.entry.name);
        const f = tileFile(mm[1], mm[2], mm[3]);
        const dir = path.dirname(f);
        if (!dirs.has(dir) && !newDirs.has(dir)) newDirs.add(dir);
        jobs.push({ f, data });
      }
      // 目录与瓦片都整批并发写：逐个串行 await 会让 2 万个小文件排队到几十秒
      await Promise.all([...newDirs].map((d) => fs.promises.mkdir(d, { recursive: true })));
      [...newDirs].forEach((d) => dirs.add(d));
      await Promise.all(jobs.map(async (w) => {
        await fs.promises.writeFile(w.f, w.data);
        bytes += w.data.length; written++; j.processed++;
      }));
      await new Promise((r) => setImmediate(r));
    }
    m.tiles = written;
    m.bytes = bytes;
    m.importedAt = new Date().toLocaleString('zh-CN', { hour12: false });
    await fs.promises.writeFile(path.join(OUT, 'manifest.json'), JSON.stringify(m, null, 2), 'utf8');
    clearCache();
    j.tiles = written; j.bytes = bytes; j.ok = true;
    j.processed = j.count;
  } catch (e) {
    j.error = e && e.message ? e.message : String(e);
  } finally {
    if (z) await zipReader.close(z).catch(() => {});
    await fs.promises.unlink(j.tmp).catch(() => {});
    // 状态收尾放在清理之后：前端看到 running=false 时临时包已删、phase 已定稿
    j.phase = j.ok ? 'done' : 'error';
    j.running = false;
    j.finishedAt = new Date().toLocaleString('zh-CN', { hour12: false });
  }
}

module.exports = {
  OUT, REGION, publicInfo, status, manifest, clearCache,
  tileFile, readTile, ping, markOffline, resetPing,
  startDownload, stopDownload, downloadState,
  exportZip, exportEntries, streamExport, importZip,
  beginImport, appendImportChunk, finishImport, importState,
};
