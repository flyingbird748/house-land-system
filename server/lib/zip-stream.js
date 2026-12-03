'use strict';
/**
 * 流式 ZIP（store 模式）写出器 —— 零依赖，专供大包导出。
 *
 * 与 xlsx-writer.buildZip() 的区别：buildZip 要求先把所有文件内容读进内存，
 * 再一次性 Buffer.concat 出整个 zip。离线地图包约 1.9 万片 / 128MB，
 * 那样会长时间同步占住 Node 事件循环、占用数百 MB 内存，表现为「点了导出
 * 整个系统卡死」。这里逐条目异步读文件、边读边写响应，全程只持有单片内容，
 * 每次 await 都让出事件循环，其它请求可正常响应。
 *
 * 生成的 zip 与 buildZip 格式完全一致（UTF-8 文件名 flag、store、无压缩），
 * 可被引擎自带的 xlsx.readZip / 系统资源管理器 / PowerShell 正常解压。
 */
const fs = require('fs');

/* ------------------------------ CRC32 ------------------------------ */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

function dosDateTime(d = new Date()) {
  const time = ((d.getHours() & 31) << 11) | ((d.getMinutes() & 63) << 5) | ((d.getSeconds() / 2) & 31);
  const date = (((d.getFullYear() - 1980) & 127) << 9) | (((d.getMonth() + 1) & 15) << 5) | (d.getDate() & 31);
  return { time, date };
}

/* ------------------------------ ZIP 结构 ------------------------------ */
function localHeader(name, size, crc, time, date) {
  const b = Buffer.alloc(30);
  b.writeUInt32LE(0x04034b50, 0);
  b.writeUInt16LE(20, 4);
  b.writeUInt16LE(0x0800, 6);  // UTF-8 文件名
  b.writeUInt16LE(0, 8);       // store
  b.writeUInt16LE(time, 10);
  b.writeUInt16LE(date, 12);
  b.writeUInt32LE(crc, 14);
  b.writeUInt32LE(size, 18);
  b.writeUInt32LE(size, 22);
  b.writeUInt16LE(name.length, 26);
  b.writeUInt16LE(0, 28);
  return b;
}

function centralHeader(name, size, crc, offset, time, date) {
  const b = Buffer.alloc(46);
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE(20, 4);
  b.writeUInt16LE(20, 6);
  b.writeUInt16LE(0x0800, 8);
  b.writeUInt16LE(0, 10);
  b.writeUInt16LE(time, 12);
  b.writeUInt16LE(date, 14);
  b.writeUInt32LE(crc, 16);
  b.writeUInt32LE(size, 20);
  b.writeUInt32LE(size, 24);
  b.writeUInt16LE(name.length, 28);
  b.writeUInt32LE(offset, 42);
  return b;
}

function eocd(count, centralSize, offset) {
  const b = Buffer.alloc(22);
  b.writeUInt32LE(0x06054b50, 0);
  b.writeUInt16LE(count, 8);
  b.writeUInt16LE(count, 10);
  b.writeUInt32LE(centralSize, 12);
  b.writeUInt32LE(offset, 16);
  return b;
}

/** 尊重 backpressure 的写；客户端中途断开时 reject，避免半截包被当成成功 */
function write(res, buf) {
  if (res.destroyed || res.writableEnded) return Promise.reject(new Error('客户端已断开'));
  if (res.write(buf)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      res.removeListener('drain', onDrain);
      res.removeListener('error', onErr);
      res.removeListener('close', onErr);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onErr = (err) => { cleanup(); reject(err || new Error('连接已中断')); };
    res.once('drain', onDrain);
    res.once('error', onErr);
    res.once('close', onErr);
  });
}

/**
 * 把条目流式写成 zip 并直接写入响应。
 * @param {http.ServerResponse} res 已 writeHead 的响应（不要设置 Content-Length，走 chunked）
 * @param {Array<{name:string, file?:string, data?:Buffer, minSize?:number}>} entries
 * @param {{yieldEvery?:number, onProgress?:Function}} [opts]
 * @returns {Promise<{count:number, bytes:number, offset:number}>}
 */
async function writeZip(res, entries, opts = {}) {
  const { time, date } = dosDateTime();
  const centrals = [];
  // 小批并发预读：逐片串行 await 会让 2 万个小文件的 IO 调度开销放大到几十秒，
  // 一批并发读、合并成一块再写，可以把耗时压回几秒，同时每批都让出事件循环。
  const batchSize = Math.max(1, Number(opts.batchSize) || Number(opts.yieldEvery) || 16);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  let offset = 0, count = 0, bytes = 0;

  const readOne = async (e) => {
    if (!e || !e.name) return null;
    let data = e.data;
    if (!Buffer.isBuffer(data)) {
      if (!e.file) return null;
      try { data = await fs.promises.readFile(e.file); }
      catch (err) { return null; }  // 缺片 / 不可读，跳过
    }
    // 与旧版一致：过小的文件视为坏片
    if (e.minSize && data.length <= e.minSize) return null;
    return { e, data };
  };

  for (let i = 0; i < entries.length; i += batchSize) {
    const batch = await Promise.all(entries.slice(i, i + batchSize).map(readOne));
    const parts = [];
    for (const item of batch) {
      if (!item) continue;
      const name = Buffer.from(item.e.name, 'utf8');
      const data = item.data;
      const crc = crc32(data);
      parts.push(localHeader(name, data.length, crc, time, date), name, data);
      centrals.push(Buffer.concat([centralHeader(name, data.length, crc, offset, time, date), name]));
      offset += 30 + name.length + data.length;
      count++;
      bytes += data.length;
    }
    if (parts.length) await write(res, Buffer.concat(parts));
    if (onProgress && (i % (batchSize * 16) === 0 || i + batchSize >= entries.length)) {
      onProgress(Math.min(i + batchSize, entries.length), entries.length, count, bytes);
    }
    // 每批让出一次：即使文件全部命中系统缓存，其它请求也不会被饿着
    await new Promise((r) => setImmediate(r));
  }

  const centralBuf = Buffer.concat(centrals);
  await write(res, centralBuf);
  await write(res, eocd(count, centralBuf.length, offset));
  return { count, bytes, offset };
}

module.exports = { writeZip, crc32, localHeader, centralHeader, eocd };
