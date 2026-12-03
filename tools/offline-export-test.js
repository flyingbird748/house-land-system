'use strict';
/**
 * 回归：离线地图数据包导出改为流式（修复「点导出后系统卡死」）
 *   ① zip 格式 / CRC / 条目内容正确（自带解析器 + 手工校验）
 *   ② 缺片、坏片（≤minSize）跳过
 *   ③ 导出期间事件循环仍可响应（对照旧版同步 buildZip）
 *   ④ 服务端路由、前端进度、前端产物
 * 纯 Node、零外部依赖；三端各自可跑（在各自项目根目录执行）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const zipStream = require(path.join(ROOT, 'server/lib/zip-stream.js'));
const writer = require(path.join(ROOT, 'server/lib/xlsx-writer.js'));
const xlsx = require(path.join(ROOT, 'server/lib/xlsx.js'));
const offlinemap = require(path.join(ROOT, 'server/lib/offlinemap.js'));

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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-offline-export-'));
function sink() {
  return {
    chunks: [], destroyed: false, writableEnded: false,
    write(buf) { this.chunks.push(Buffer.from(buf)); return true; },
    once() {}, removeListener() {},
  };
}
function png(seed, size) {
  const b = Buffer.alloc(size, 0);
  b[0] = 0x89; b[1] = 0x50; b[2] = 0x4e; b[3] = 0x47;
  for (let i = 4; i < size; i++) b[i] = (seed * 31 + i * 7) & 0xff;
  return b;
}
function file(name, buf) {
  const p = path.join(TMP, name.replace(/[^\w.-]/g, '_'));
  fs.writeFileSync(p, buf);
  return p;
}

/** 从 zip 二进制里读出 central directory，校验 CRC / 尺寸 / offset */
function inspectZip(buf) {
  const eocdAt = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  ok(eocdAt >= 0, '缺少 EOCD');
  const n = buf.readUInt16LE(eocdAt + 10);
  const cdSize = buf.readUInt32LE(eocdAt + 12);
  const cdOff = buf.readUInt32LE(eocdAt + 16);
  const out = [];
  let p = cdOff;
  for (let i = 0; i < n; i++) {
    ok(buf.readUInt32LE(p) === 0x02014b50, 'central header 签名错误 @' + p);
    const crc = buf.readUInt32LE(p + 16);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    ok(buf.readUInt32LE(localOff) === 0x04034b50, name + ' local header 签名错误');
    const dataOff = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
    const data = buf.slice(dataOff, dataOff + size);
    ok(zipStream.crc32(data) === crc, name + ' CRC 不匹配');
    out.push({ name, crc, size, data, localOff });
    p += 46 + nameLen + extraLen + commentLen;
  }
  ok(p === cdOff + cdSize, 'central directory 长度不符');
  return out;
}

console.log('离线地图导出：流式 zip / 不阻塞事件循环 回归\n');

(async () => {
  /* ---------------- 一、zip 格式与内容 ---------------- */
  const a = png(1, 512), b = png(2, 700), c = png(3, 320);
  const entries = [
    { name: 'manifest.json', data: Buffer.from('{"format":"wb-offline-map/1","tiles":3}', 'utf8') },
    { name: 'districts.json', data: Buffer.from('{"format":"x","districts":[]}', 'utf8') },
    { name: 'tiles/vec/8/1/2.png', file: file('a.png', a) },
    { name: 'tiles/vec/8/1/3.png', file: file('b.png', b), minSize: 100 },
    { name: 'tiles/vec/8/1/4.png', file: file('c.png', c), minSize: 100 },
    { name: 'tiles/vec/8/1/5.png', file: file('bad.png', Buffer.alloc(40)), minSize: 100 },
    { name: 'tiles/vec/8/1/6.png', file: path.join(TMP, 'missing.png'), minSize: 100 },
  ];
  let buf, stat;
  await step('writeZip 生成可被自带解析器读取的完整 zip（含 UTF-8 名 / EOCD）', async () => {
    const s = sink();
    stat = await zipStream.writeZip(s, entries);
    buf = Buffer.concat(s.chunks);
    const files = xlsx.readZip(buf);
    ok(files instanceof Map, 'readZip 未返回条目表');
    ok(files.has('manifest.json') && files.has('tiles/vec/8/1/2.png'), 'zip 缺少关键条目');
    ok(stat.count === 5, '条目数不对（应跳过坏片与缺片）：' + stat.count);
    ok(stat.bytes === 512 + 700 + 320 + entries[0].data.length + entries[1].data.length, '字节统计不对');
  });

  await step('逐条目校验 local header / CRC / 尺寸 / central offset 与内容', () => {
    const list = inspectZip(buf);
    ok(list.length === 5, 'central directory 条目数不对：' + list.length);
    const get = (n) => list.find((x) => x.name === n);
    ok(get('tiles/vec/8/1/2.png').data.equals(a), '瓦片 2 内容不一致');
    ok(get('tiles/vec/8/1/3.png').data.equals(b), '瓦片 3 内容不一致');
    ok(get('tiles/vec/8/1/4.png').data.equals(c), '瓦片 4 内容不一致');
    ok(get('manifest.json').data.toString('utf8').includes('wb-offline-map/1'), 'manifest 内容不一致');
    ok(!get('tiles/vec/8/1/5.png') && !get('tiles/vec/8/1/6.png'), '坏片 / 缺片未被跳过');
  });

  await step('与旧版 buildZip 格式兼容：同名条目 CRC / 数据一致', () => {
    const legacy = writer.buildZip(entries.slice(0, 5).map((e) => ({ name: e.name, data: e.data || fs.readFileSync(e.file) })));
    const oldList = inspectZip(legacy);
    const newList = inspectZip(buf);
    ok(oldList.length === newList.length, '条目数不一致');
    oldList.forEach((o) => {
      const n = newList.find((x) => x.name === o.name);
      ok(n && n.crc === o.crc && n.size === o.size, 'CRC 或尺寸与旧版不一致：' + o.name);
    });
  });

  await step('writeZip 尊重 backpressure（write 返回 false 时等待 drain）', async () => {
    let pending = 0, drained = 0;
    const s = {
      destroyed: false, writableEnded: false, chunks: [],
      _listeners: {},
      once(ev, fn) { (this._listeners[ev] = this._listeners[ev] || []).push(fn); },
      removeListener(ev, fn) {
        const a = this._listeners[ev] || [];
        const i = a.indexOf(fn);
        if (i >= 0) a.splice(i, 1);
      },
      emit(ev, arg) { (this._listeners[ev] || []).slice().forEach((f) => f(arg)); },
      write(b2) {
        this.chunks.push(Buffer.from(b2));
        pending++;
        if (pending % 2 === 0) return true;
        setTimeout(() => { drained++; this.emit('drain'); }, 1);
        return false;
      },
    };
    await zipStream.writeZip(s, entries, { batchSize: 2 });
    ok(drained > 0, '未等待 drain');
    ok(inspectZip(Buffer.concat(s.chunks)).length === stat.count, '分批写出后 zip 条目不完整');
  });

  /* ---------------- 二、不阻塞事件循环 ---------------- */
  await step('流式导出期间事件循环仍可响应；旧版同步 buildZip 期间完全卡住', async () => {
    const many = [];
    for (let i = 0; i < 600; i++) many.push({ name: 'tiles/vec/9/1/' + i + '.png', file: file('m' + i + '.png', png(i + 10, 2048)) });
    let beats = 0;
    const timer = setInterval(() => { beats++; }, 1);
    const t0 = Date.now();
    const s = sink();
    await zipStream.writeZip(s, many, { yieldEvery: 8 });
    const streamMs = Date.now() - t0;
    clearInterval(timer);

    let beatsOld = 0;
    const timerOld = setInterval(() => { beatsOld++; }, 1);
    const t1 = Date.now();
    const oldBuf = writer.buildZip(many.map((e) => ({ name: e.name, data: fs.readFileSync(e.file) })));
    const syncMs = Date.now() - t1;
    clearInterval(timerOld);
    ok(beats > 0, '流式导出期间心跳为 0，仍阻塞了事件循环');
    ok(beatsOld === 0, '对照组（同步版）应阻塞事件循环，实测 beats=' + beatsOld);
    ok(oldBuf.length > 600 * 2048, '对照组 zip 尺寸异常');
    console.log('    · 流式 ' + streamMs + 'ms / 心跳 ' + beats + ' 次；同步 ' + syncMs + 'ms / 心跳 ' + beatsOld + ' 次');
  });

  /* ---------------- 三、服务端接线 ---------------- */
  await step('offlinemap 新增 exportEntries：只列路径、不预读文件内容', () => {
    ok(/function exportEntries\(\)/.test(offSrc), '缺少 exportEntries');
    const body = offSrc.slice(offSrc.indexOf('function exportEntries()'), offSrc.indexOf('/** 流式导出到已 writeHead'));
    ok(body.includes("name: 'manifest.json', file:"), 'manifest 未以 file 形式列出');
    ok(body.includes('minSize: 100'), '未标记坏片阈值');
    ok(!/readFileSync\(f\)/.test(body), 'exportEntries 仍在读文件内容');
    ok(typeof offlinemap.exportEntries === 'function' && typeof offlinemap.streamExport === 'function', '未导出新接口');
  });

  await step('真实包（若存在）条目数与首两项顺序正确', () => {
    const m = offlinemap.manifest();
    if (!m) { console.log('    · 本机无离线包，跳过真实条目检查'); return; }
    const es = offlinemap.exportEntries();
    ok(es.length > 1000, '真实包条目数异常：' + es.length);
    ok(es[0].name === 'manifest.json', '首条目不是 manifest.json');
    ok(es.some((e) => e.name === 'districts.json'), '缺少行政区边界条目');
    // 按 levels.rects 展开的是「候选路径」，其中下载失败 / 过小的缺片会在
    // 流式写出时被跳过；manifest.tiles 是实际成功落盘的片数，两者本就不等。
    const rectCount = m.levels.reduce((s, l) => s + l.rects.reduce(
      (t, [x0, y0, x1, y1]) => t + (x1 - x0 + 1) * (y1 - y0 + 1), 0), 0);
    const tileEntries = es.filter((e) => e.name.startsWith('tiles/vec/'));
    ok(tileEntries.length === rectCount, '瓦片候选路径数与 levels.rects 不符');
    ok(rectCount >= m.tiles, '候选路径应覆盖实际瓦片数');
    ok(tileEntries.every((e) => /^tiles\/vec\/\d+\/\d+\/\d+\.png$/.test(e.name) && e.file), '瓦片条目名或路径不合法');
    ok(es.every((e) => !e.data), '条目里预读了文件内容');
  });

  await step('导出路由改为流式：校验后 writeHead → streamExport → res.end', () => {
    const block = srvSrc.slice(srvSrc.indexOf('导出离线包为 zip，便于迁移'), srvSrc.indexOf("route('POST', /^\\/api\\/map\\/offline\\/import"));
    ok(block.includes('offlinemap.exportEntries()'), '路由未先列出条目');
    ok(block.includes('offlinemap.streamExport(res, entries)'), '路由未走流式导出');
    ok(!/offlinemap\.exportZip\(\)/.test(block), '路由仍在调用旧的一次性导出');
    ok(!/'Content-Length'/.test(block), '流式响应不应设置 Content-Length（走 chunked）');
    ok(block.includes('res.end()') && block.includes('res.destroy()'), '缺少收尾或中断处理');
    ok(block.includes('requireSysAdmin'), '导出权限校验丢失');
  });

  /* ---------------- 四、前端与产物 ---------------- */
  await step('前端导出按钮有流式进度、防重复点击与失败提示', () => {
    const block = uiSrc.slice(uiSrc.indexOf("on($('#of-export'"), uiSrc.indexOf("on($('#of-pick'"));
    ok(block.includes('res.body.getReader()'), '未流式读取响应');
    ok(block.includes('已接收'), '未显示已接收进度');
    ok(block.includes('btn.disabled = true') && block.includes('btn.disabled = false'), '未防重复点击 / 未恢复按钮');
    ok(block.includes('导出完成') && block.includes('toast(e.message'), '缺少成功 / 失败反馈');
    ok(!block.includes('downloadAuth('), '仍在用无进度的旧下载方式');
  });

  await step('web/index.html 已内联新前端代码（需先 node tools/build.js）', () => {
    ok(htmlSrc.length > 0, 'index.html 不存在');
    ['正在导出离线数据包', '已接收 ', '/api/map/offline/export'].forEach((k) => {
      ok(htmlSrc.includes(k), 'index.html 缺少 ' + k);
    });
  });

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  if (fail) process.exit(2);
})();
