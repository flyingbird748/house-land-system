'use strict';
/**
 * 备份 / 恢复进度条改造的隔离自检
 *   BASE=http://127.0.0.1:9018 node tools/backup-progress-test.js
 * 只在指定的临时库 / 临时端口上跑，自建自清测试数据，不碰真实库。
 */
const BASE = process.env.BASE || 'http://127.0.0.1:9018';
const { parsePackage } = require('../server/lib/backup.js');

let pass = 0; let fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra === undefined ? '' : ' → ' + JSON.stringify(extra))); }
}
function section(t) { console.log('\n[' + t + ']'); }

async function api(method, p, body, token) {
  const res = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' },
      token ? { Authorization: 'Bearer ' + token } : {}),
    body: body === undefined || body === null ? undefined : JSON.stringify(body),
  });
  const ct = res.headers.get('content-type') || '';
  let data;
  try { data = ct.includes('json') ? await res.json() : await res.text(); }
  catch (e) { data = ''; }
  return { status: res.status, data };
}

(async () => {
  console.log('备份恢复进度自检 —— ' + BASE);
  const lg = await api('POST', '/api/auth/login', { username: 'admin', password: 'admin123' });
  check('登录', lg.status === 200 && !!lg.data.token, { status: lg.status, body: String(lg.data).slice(0, 120) });
  if (!lg.data || !lg.data.token) process.exit(1);
  const T = lg.data.token;

  const UNIT = '进度自检单位-' + Date.now().toString(36);
  const ua = await api('POST', '/api/units', { name: UNIT }, T);
  check('建单位', ua.status === 200 && !!(ua.data.unit || {}).id, ua);
  const aa = await api('POST', '/api/assets', {
    unit: UNIT, name: '进度自检资产', category: '办公用房', useStatus: '自用', area: 123.45,
  }, T);
  check('建资产', aa.status === 200, aa);
  const aid = (aa.data.asset || {}).id;

  section('流式备份 GET /api/backup');
  const res = await fetch(BASE + '/api/backup?unit=' + encodeURIComponent(UNIT), {
    headers: { Authorization: 'Bearer ' + T },
  });
  check('备份响应 200', res.status === 200, res.status);
  check('chunked（无 Content-Length）', !res.headers.get('content-length'), res.headers.get('content-length'));
  const chunks = []; let got = 0;
  if (res.body && res.body.getReader) {
    const reader = res.body.getReader();
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      if (part.value && part.value.length) { chunks.push(part.value); got += part.value.length; }
    }
  }
  const zipBuf = Buffer.concat(chunks);
  check('收到 zip 字节', got > 500, got);
  check('zip 魔数 PK', zipBuf[0] === 0x50 && zipBuf[1] === 0x4b, [zipBuf[0], zipBuf[1]]);
  let parsed = null;
  try { parsed = parsePackage(zipBuf); check('zip 可被 parsePackage 解析', parsed.payload.format === 'estate-backup'); }
  catch (e) { check('zip 可被 parsePackage 解析', false, e.message); }
  check('备份含测试资产', !!parsed && (parsed.payload.data.assets || []).some((a) => a.name === '进度自检资产'));

  section('分块恢复');
  const del = await api('POST', '/api/assets/batch-delete', { ids: [aid] }, T);
  check('删除测试资产', del.status === 200, del);
  const before = await api('GET', '/api/assets?unit=' + encodeURIComponent(UNIT), undefined, T);
  check('删除后确实没有了', !JSON.stringify(before.data).includes('进度自检资产'));

  const begin = await api('POST', '/api/restore/upload/begin', { total: zipBuf.length, name: 'backup.zip' }, T);
  check('begin 返回任务 id', begin.status === 200 && !!begin.data.id, begin);
  const id = begin.data.id;
  const CHUNK = 8 * 1024 * 1024;
  let chunkOk = true;
  for (let off = 0; off < zipBuf.length; off += CHUNK) {
    const part = zipBuf.subarray(off, Math.min(off + CHUNK, zipBuf.length)).toString('base64');
    const r = await api('POST', '/api/restore/upload/chunk', { id, content: part }, T);
    if (r.status !== 200) { chunkOk = false; console.log('   chunk error', r); break; }
  }
  check('全部分块上传成功', chunkOk);
  const pv = await api('POST', '/api/restore/upload/preview', { id }, T);
  check('预览 allowed', pv.status === 200 && pv.data.allowed !== false, pv);
  check('预览统计有资产', pv.status === 200 && (pv.data.counts.assets || 0) >= 1, pv.data && pv.data.counts);

  const fin = await api('POST', '/api/restore/upload/finish', { id, mode: 'merge' }, T);
  check('finish 立即返回', fin.status === 200 && fin.data.started === true, fin);
  let st = null;
  for (let i = 0; i < 160; i++) {
    const r = await api('GET', '/api/restore/upload/progress', undefined, T);
    st = r.data;
    if (st && !st.running) break;
    await new Promise((r) => setTimeout(r, 250));
  }
  check('后台恢复 done', !!st && st.phase === 'done', st);
  check('进度归一到 1', !!st && st.frac === 1, st && st.frac);
  check('阶段标签最后为完成', !!st && st.label === '完成', st && st.label);

  const after = await api('GET', '/api/assets?unit=' + encodeURIComponent(UNIT), undefined, T);
  check('资产已恢复', JSON.stringify(after.data).includes('进度自检资产'));

  section('旧接口兼容');
  const j = await fetch(BASE + '/api/backup?format=json&unit=' + encodeURIComponent(UNIT), {
    headers: { Authorization: 'Bearer ' + T },
  });
  check('?format=json 仍可用', j.status === 200, j.status);
  const jt = await j.text();
  check('纯 JSON 内容', jt.includes('estate-backup'), jt.slice(0, 80));

  console.log('\nTOTAL PASS=' + pass + ' FAIL=' + fail);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
