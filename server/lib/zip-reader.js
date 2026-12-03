'use strict';
/**
 * 磁盘 zip 随机读取器（零全量内存）——配合分块流式导入使用。
 *
 * 旧的 importZip() 要求把整个 zip Buffer 传进 xlsx.readZip()，157MB 包会
 * 同时存在多份拷贝（请求体 / base64 字符串 / Buffer / 每个条目 subarray）。
 * 这里只读末尾 EOCD + 中央目录（约 2MB），之后按偏移从磁盘读条目内容，
 * 并用「一次读一整批连续区间」避免为上万个瓦片做数万次系统调用。
 */
const fs = require('fs');
const zlib = require('zlib');
const { crc32 } = require('./zip-stream.js');

/** 从指定位置读满 len 字节（filehandle.read 可能短读） */
async function readAt(fh, pos, len) {
  const b = Buffer.alloc(len);
  let got = 0;
  while (got < len) {
    const r = await fh.read(b, got, len - got, pos + got);
    if (!r || !r.bytesRead) throw new Error('zip 数据意外截断');
    got += r.bytesRead;
  }
  return b;
}

/** 打开 zip，返回 { fh, size, cdOff, entries }；entries 按中央目录顺序 */
async function open(zipPath) {
  const fh = await fs.promises.open(zipPath, 'r');
  try {
    const size = (await fh.stat()).size;
    if (size < 22) throw new Error('文件过小，不是有效的 zip');
    const tailLen = Math.min(size, 65557);
    const tail = await readAt(fh, size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('不是有效的 zip 文件（未找到尾部记录）');
    const total = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOff = tail.readUInt32LE(eocd + 16);
    if (!total || cdOff + cdSize > size || cdSize > 64 * 1024 * 1024) {
      throw new Error('zip 中央目录损坏或越界');
    }
    const cd = await readAt(fh, cdOff, cdSize);
    const entries = [];
    let p = 0;
    for (let n = 0; n < total; n++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 中央目录损坏');
      const nameLen = cd.readUInt16LE(p + 28);
      const extraLen = cd.readUInt16LE(p + 30);
      const commentLen = cd.readUInt16LE(p + 32);
      entries.push({
        name: cd.toString('utf8', p + 46, p + 46 + nameLen),
        method: cd.readUInt16LE(p + 10),
        crc: cd.readUInt32LE(p + 16),
        compSize: cd.readUInt32LE(p + 20),
        localPos: cd.readUInt32LE(p + 42),
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return { fh, size, cdOff, entries };
  } catch (e) {
    await fh.close().catch(() => {});
    throw e;
  }
}

function decode(raw, method, name) {
  if (method === 0) return raw;
  if (method === 8) return zlib.inflateRawSync(raw);
  throw new Error('不支持的压缩方式：' + name);
}

/** 严格读取单个条目（manifest / 边界文件用），CRC 不符直接抛错 */
async function read(z, entry) {
  const lh = await readAt(z.fh, entry.localPos, 30);
  if (lh.readUInt32LE(0) !== 0x04034b50) throw new Error('zip 本地头损坏：' + entry.name);
  const ds = entry.localPos + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
  const data = decode(await readAt(z.fh, ds, entry.compSize), entry.method, entry.name);
  if (crc32(data) !== entry.crc) throw new Error('zip 条目 CRC 校验失败：' + entry.name);
  return data;
}

/**
 * 批量读取：zip 的 local 条目按 localPos 连续排列，一次读完整批区间再切片，
 * 单批只做 1 次文件读取。坏片返回 data=null 由调用方跳过。
 * nextPos 传下一批首个条目的 localPos（最后一批传中央目录起点 cdOff）。
 */
async function readBatch(z, entries, nextPos) {
  const sorted = entries.slice().sort((a, b) => a.localPos - b.localPos);
  const start = sorted[0].localPos;
  const end = Math.min(nextPos == null ? z.size : nextPos, z.size);
  if (end <= start) throw new Error('zip 条目区间异常');
  const block = await readAt(z.fh, start, end - start);
  return sorted.map((e) => {
    try {
      const p = e.localPos - start;
      if (p < 0 || p + 30 > block.length || block.readUInt32LE(p) !== 0x04034b50) throw new Error('local');
      const ds = p + 30 + block.readUInt16LE(p + 26) + block.readUInt16LE(p + 28);
      if (ds + e.compSize > block.length) throw new Error('data');
      const data = decode(block.slice(ds, ds + e.compSize), e.method, e.name);
      if (crc32(data) !== e.crc) throw new Error('crc');
      return { entry: e, data };
    } catch (err) {
      return { entry: e, data: null };
    }
  });
}

async function close(z) { if (z && z.fh) await z.fh.close(); }

module.exports = { open, read, readBatch, close };
