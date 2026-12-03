'use strict';
/**
 * 回归：离线地图「分块流式导入」+ 导出/导入进度条
 *   ① zip-reader 从磁盘随机读 / 批量读 / CRC 校验
 *   ② begin/append/finish 分块落盘 → 后台解压 → 进度状态 → 瓦片与 manifest 完整
 *   ③ 非法包拒绝、事件循环不阻塞（对照旧同步 importZip）
 *   ④ 路由、前端进度条、前端产物
 * 全部写到系统临时目录（WB_OFFLINE_DIR），绝不碰项目内真实瓦片。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-offline-import-'));
process.env.WB_OFFLINE_DIR = TMP;   // 必须在 require offlinemap 之前

const ROOT = path.join(__dirname, '..');
const om = require(path.join(ROOT, 'server/lib/offlinemap.js'));
const zipStream = require(path.join(ROOT, 'server/lib/zip-stream.js'));
const zipReader = require(path.join(ROOT, 'server/lib/zip-reader.js'));

const offSrc = fs.readFileSync(path.join(ROOT, 'server/lib/offlinemap.js'), 'utf8');
const srvSrc = fs.readFileSync(path.join(ROOT, 'server/server.js'), 'utf8');
const uiSrc = fs.readFileSync(path.join(ROOT, 'web/src/11-settings.js'), 'utf8');
const htmlSrc = fs.existsSync(path.join(ROOT, 'web/index.html'))
  ? fs.readFileSync(path.join(ROOT, 'web/index.html'), 'utf8') : '';

let pass = 0, fail = 0;
function ok(c, m) { if (!c) throw new Error(m); }
function step(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { pass++; console.log('  ✓ ' + name); },
    (e) => { fail++; console.log('  ✗ ' + name + ' —— ' + e.message); }
  );
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function png(seed, size) {
  const b = Buffer.alloc(size, 0);
  b[0] = 0x89; b[1] = 0x50; b[2] = 0x4e; b[3] = 0x47;
  for (let i = 4; i < size; i++) b[i] = (seed * 31 + i * 7) & 0xff;
  return b;
}
function sink() {
  return {
    chunks: [], destroyed: false, writableEnded: false,
    write(b) { this.chunks.push(Buffer.from(b)); return true; },
    once() {}, removeListener() {},
  };
}
async function buildZip(tiles, opts = {}) {
  const list = [];
  if (opts.withManifest !== false) {
    list.push({
      name: 'manifest.json',
      data: Buffer.from(JSON.stringify({
        format: opts.format || 'wb-offline-map/1',
        tiles: tiles.length,
        bytes: tiles.reduce((s, t) => s + t.data.length, 0),
        levels: [{ z: 8, rects: [[0, 0, 0, 0]] }],
        districts: [],
      })),
    });
  }
  if (opts.withBoundary !== false) {
    list.push({ name: 'districts.json', data: Buffer.from(JSON.stringify({ format: 'wb-districts/1', districts: [{ name: '渝中区' }] })) });
  }
  tiles.forEach((t) => list.push({ name: t.name, data: t.data }));
  const s = sink();
  await zipStream.writeZip(s, list);
  return Buffer.concat(s.chunks);
}
function tilesOf(n, startY = 0) {
  // z=8 时 x/y 必须 < 256，超过 200 就进位到下一个 x，保证坐标合法
  return Array.from({ length: n }, (_, i) => {
    const k = startY + i;
    return {
      name: 'tiles/vec/8/' + (1 + Math.floor(k / 200)) + '/' + (k % 200) + '.png',
      data: png(i + 1, 320 + (i % 7) * 13),
    };
  });
}
async function waitImport(ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const s = om.importState();
    if (!s.running) return s;
    await delay(15);
  }
  throw new Error('导入任务超时');
}
async function doImport(buf, chunkSize) {
  const s = om.beginImport(buf.length);
  const stepSize = chunkSize || Math.max(1024, Math.ceil(buf.length / 3));
  for (let i = 0; i < buf.length; i += stepSize) {
    await om.appendImportChunk(s.id, buf.subarray(i, i + stepSize).toString('base64'));
  }
  om.finishImport(s.id);
  return waitImport();
}

console.log('离线地图：分块流式导入 + 进度条 回归\n');

(async () => {
  /* ---------------- 一、zip-reader ---------------- */
  const tiles = tilesOf(6);
  const zip = await buildZip(tiles);
  const zipPath = path.join(TMP, 'source.zip');
  fs.writeFileSync(zipPath, zip);
  let z;

  await step('zipReader.open 只读中央目录，条目名/数量正确', async () => {
    z = await zipReader.open(zipPath);
    ok(z.entries.length === tiles.length + 2, '条目数不对：' + z.entries.length);
    ok(z.entries[0].name === 'manifest.json' && z.entries[1].name === 'districts.json', '前两条目顺序不对');
    ok(z.cdOff > 0 && z.cdOff < z.size, '中央目录偏移异常');
  });

  await step('zipReader.read 严格读取并校验 CRC（manifest 内容正确）', async () => {
    const m = JSON.parse((await zipReader.read(z, z.entries[0])).toString('utf8'));
    ok(m.format === 'wb-offline-map/1' && m.tiles === tiles.length, 'manifest 内容不对');
  });

  await step('zipReader.readBatch 一次读一整批，瓦片内容与原文逐字节一致', async () => {
    const list = z.entries.filter((e) => e.name.startsWith('tiles/vec/'));
    const items = await zipReader.readBatch(z, list, z.cdOff);
    ok(items.length === tiles.length && items.every((x) => x.data), '批量读取有条目失败');
    const byName = new Map(tiles.map((t) => [t.name, t.data]));
    items.forEach((x) => ok(x.data.equals(byName.get(x.entry.name)), '内容不一致：' + x.entry.name));
  });

  await step('损坏的条目 CRC 能被检出（不静默写坏瓦片）', async () => {
    const bad = Buffer.from(zip);
    const m = z.entries[0];
    const lh = bad.subarray(m.localPos, m.localPos + 30);
    const ds = m.localPos + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    bad[ds + 5] ^= 0xff;
    const badPath = path.join(TMP, 'bad.zip');
    fs.writeFileSync(badPath, bad);
    const bz = await zipReader.open(badPath);
    let threw = false;
    try { await zipReader.read(bz, bz.entries[0]); } catch (e) { threw = /CRC/.test(e.message); }
    await zipReader.close(bz);
    ok(threw, 'CRC 损坏未被检出');
  });

  await step('zipReader.close 释放文件句柄', async () => {
    await zipReader.close(z);
    z = null;
  });

  /* ---------------- 二、分块导入主流程 ---------------- */
  await step('begin/append/finish：分块落盘 → 后台解压 → 瓦片与边界文件完整', async () => {
    const st = await doImport(zip, 700);
    ok(st.phase === 'done' && !st.running, '导入未成功：' + st.phase + ' ' + st.error);
    ok(st.tiles === tiles.length && st.processed === st.count, '进度或片数不对：' + JSON.stringify(st));
    const out = om.OUT;
    const m = JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8'));
    ok(m.tiles === tiles.length && m.bytes > 0, 'manifest 统计未更新');
    const bd = JSON.parse(fs.readFileSync(path.join(out, 'districts.json'), 'utf8'));
    ok(bd.format === 'wb-districts/1' && bd.districts.length === 1, '边界文件未落盘');
    tiles.forEach((t) => {
      const mm = /^tiles\/vec\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(t.name);
      const f = om.tileFile(mm[1], mm[2], mm[3]);
      ok(fs.existsSync(f) && fs.readFileSync(f).equals(t.data), '瓦片内容不一致：' + t.name);
    });
    ok(fs.readdirSync(TMP).filter((x) => /^import-.*\.zip$/.test(x)).length === 0, '临时 zip 未清理');
  });

  await step('导入期间进度状态可查（uploading → extracting → done）', async () => {
    const buf = await buildZip(tilesOf(80));
    const seen = new Set();
    const s = om.beginImport(buf.length);
    seen.add(om.importState().phase);
    for (let i = 0; i < buf.length; i += 4096) {
      await om.appendImportChunk(s.id, buf.subarray(i, i + 4096).toString('base64'));
    }
    om.finishImport(s.id);
    const end = Date.now() + 8000;
    while (Date.now() < end) {
      const st = om.importState();
      seen.add(st.phase);
      if (!st.running) break;
      await delay(5);
    }
    ok(seen.has('uploading'), '缺少上传阶段');
    ok(seen.has('extracting') || seen.has('done'), '缺少解压阶段');
    const fin = om.importState();
    ok(fin.phase === 'done' && fin.count === 82 && fin.processed === fin.count, '最终进度不对：' + JSON.stringify(fin));
  });

  await step('非法包拒绝：缺 manifest / 版本不兼容 / 非法瓦片坐标', async () => {
    let st = await doImport(await buildZip(tilesOf(2), { withManifest: false }), 500);
    ok(st.phase === 'error' && /manifest\.json/.test(st.error), '缺 manifest 未拒绝：' + st.phase + ' ' + st.error);
    st = await doImport(await buildZip(tilesOf(2), { format: 'bad/9' }), 500);
    ok(st.phase === 'error' && /版本不兼容/.test(st.error), '版本不兼容未拒绝：' + st.error);
    st = await doImport(await buildZip([{ name: 'tiles/vec/99/0/0.png', data: png(9, 300) }]), 500);
    ok(st.phase === 'error' && /非法瓦片坐标/.test(st.error), '非法坐标未拒绝：' + st.error);
  });

  await step('会话校验：无效 id、未传完、超限块都被拒绝', async () => {
    const b = await buildZip(tilesOf(2));
    const s = om.beginImport(b.length);
    let threw = 0;
    try { await om.appendImportChunk('wrong-id', 'AAAA'); } catch (e) { threw++; }
    try { await om.appendImportChunk(s.id, Buffer.alloc(17 * 1024 * 1024).toString('base64')); } catch (e) { threw++; }
    try { om.finishImport(s.id); } catch (e) { threw++; }
    ok(threw === 3, '会话/大小/完整性校验不全：' + threw);
    ok(om.importState().running, '被拒绝后任务不应提前结束');
    // 收尾：补齐全部分块并正常结束，避免留下 running 状态
    await om.appendImportChunk(s.id, b.toString('base64'));
    om.finishImport(s.id);
    await waitImport();
  });

  /* ---------------- 三、不阻塞事件循环 ---------------- */
  await step('分块导入期间事件循环可响应；旧版同步 importZip 期间完全卡住', async () => {
    const many = tilesOf(400);
    const buf = await buildZip(many);
    let beats = 0;
    const timer = setInterval(() => { beats++; }, 2);
    const st = await doImport(buf, 64 * 1024);
    clearInterval(timer);
    ok(st.phase === 'done', '大批量导入失败：' + st.error);
    ok(beats > 0, '导入期间心跳为 0，仍阻塞事件循环');

    let oldBeats = 0;
    const oldTimer = setInterval(() => { oldBeats++; }, 2);
    om.importZip(buf);
    clearInterval(oldTimer);
    ok(oldBeats === 0, '对照组（同步版）应阻塞事件循环，实测 beats=' + oldBeats);
    console.log('    · 流式导入心跳 ' + beats + ' 次 / 同步版 ' + oldBeats + ' 次');
  });

  /* ---------------- 四、服务端与前端 ---------------- */
  await step('offlinemap 暴露分块导入接口且使用磁盘随机读', () => {
    ['beginImport', 'appendImportChunk', 'finishImport', 'importState'].forEach((k) => {
      ok(typeof om[k] === 'function', '缺少接口 ' + k);
    });
    ok(/zipReader\.open\(j\.tmp\)/.test(offSrc), '解压未走磁盘随机读');
    ok(/zipReader\.readBatch/.test(offSrc), '未批量读取瓦片');
    ok(/fs\.promises\.appendFile/.test(offSrc), '分块未异步落盘');
    ok(!/readFileSync\(f\)/.test(offSrc.slice(offSrc.indexOf('function extractImport'))), '解压仍在同步读文件');
  });

  await step('server.js 新增 4 个分块导入路由，带鉴权与体积上限', () => {
    ['import\\/begin', 'import\\/chunk', 'import\\/finish', 'import\\/progress'].forEach((k) => {
      ok(srvSrc.includes(k), '缺少路由 ' + k);
    });
    const block = srvSrc.slice(srvSrc.indexOf('分块流式导入：大包不进内存'), srvSrc.indexOf('/** 设置页读取'));
    ok((block.match(/requireSysAdmin/g) || []).length >= 4, '权限校验不全');
    ok(block.includes('20 * 1024 * 1024'), '数据块体积上限缺失');
    ok(block.includes('offlinemap.importState()'), '进度接口未接状态');
  });

  await step('前端：导出/导入都有可视进度条，导入改分块上传 + 进度轮询', () => {
    ok(uiSrc.includes('class="progress of-bar"'), '缺少进度条元素');
    ok(uiSrc.includes('function setBar(') && (uiSrc.match(/setBar\(/g) || []).length >= 8, '进度条更新不完整');
    ['import/begin', 'import/chunk', 'import/finish', 'import/progress'].forEach((k) => {
      ok(uiSrc.includes(k), '前端未调用 ' + k);
    });
    ok(uiSrc.includes('const CHUNK = 8 * 1024 * 1024'), '未分块读取文件');
    const from = uiSrc.indexOf("on($('#of-file'");
    const imp = uiSrc.slice(from, uiSrc.indexOf('return card;', from));
    ok(!/f\.arrayBuffer\(\)/.test(imp), '导入仍整包读入浏览器内存');
    ok(imp.includes('part.arrayBuffer()') && imp.includes('setInterval'), '缺少分块读取或进度轮询');
    ok(uiSrc.includes('importBusy'), '缺少防重复点击');
  });

  await step('web/index.html 已内联新前端代码（需先 node tools/build.js）', () => {
    ok(htmlSrc.length > 0, 'index.html 不存在');
    ['class="progress of-bar"', '/api/map/offline/import/begin', 'import/progress', '正在校验并写入瓦片'].forEach((k) => {
      ok(htmlSrc.includes(k), 'index.html 缺少 ' + k);
    });
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  if (fail) process.exit(2);
})();
