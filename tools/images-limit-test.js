'use strict';
/**
 * 自检：每条资产的房产图片上限（9 张）
 *
 * 用法：BASE=http://127.0.0.1:9020 node tools/images-limit-test.js
 *      CRED_FILE=<json> 指定系统管理员账号（缺省 %TEMP%/bk-cred.json）
 *
 * 与 images-test.js 的区别：只依赖默认管理员账号，可在全新隔离空库上直接跑。
 * 覆盖：接口下发的上限、9 张可传、第 10 张被拒、删除后名额释放。全程自建数据并清理。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const BASE = process.env.BASE || 'http://127.0.0.1:8789';
let CRED = { username: 'admin', passwords: [] };
try {
  const f = process.env.CRED_FILE || path.join(os.tmpdir(), 'bk-cred.json');
  if (fs.existsSync(f)) CRED = Object.assign(CRED, JSON.parse(fs.readFileSync(f, 'utf8')));
} catch (e) { /* 用环境变量兜底 */ }

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
  'base64');
const LABELS = ['正面', '侧面', '室内', '其他'];

let pass = 0; let fail = 0;
const check = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra === undefined ? '' : ' → ' + JSON.stringify(extra)}`); }
};
const section = (t) => console.log(`\n[${t}]`);

async function loginAs(username, passwords) {
  for (const p of passwords || []) {
    const r = await fetch(BASE + '/api/auth/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: p }),
    });
    const j = await r.json();
    if (j && j.token) return j.token;
  }
  return '';
}

(async () => {
  console.log(`房产图片上限自检 —— ${BASE}`);
  const T = await loginAs(CRED.username, CRED.passwords);
  if (!T) { console.log('无法登录系统管理员，终止'); process.exit(1); }
  const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + T };
  const call = async (method, p, body) => {
    const r = await fetch(BASE + p, {
      method, headers: H, body: body === undefined ? undefined : JSON.stringify(body),
    });
    let j = {}; try { j = await r.json(); } catch (e) { /* 非 JSON */ }
    return { status: r.status, data: j };
  };
  const list = async (aid) => call('GET', '/api/assets/' + aid + '/images');
  const post = (aid, i) => call('POST', '/api/assets/' + aid + '/images', {
    name: 'pic' + i + '.png', label: LABELS[(i - 1) % LABELS.length],
    data: PNG_1PX.toString('base64'), w: 1, h: 1,
  });

  const tag = Date.now().toString(36);
  const unitName = `图片上限自检-${tag}`;
  let unitId = ''; let assetId = '';

  try {
    section('准备');
    const u = await call('POST', '/api/units', { name: unitName });
    unitId = (u.data.unit || {}).id || '';
    const a = await call('POST', '/api/assets', {
      name: '图片上限自检资产', unit: unitName, assetNo: 'IMGL-' + tag, area: 1,
    });
    assetId = (a.data.asset || {}).id || '';
    check('自建单位与资产成功', !!unitId && !!assetId, { unitId, assetId });

    section('一、接口下发上限');
    const info = await list(assetId);
    check('列表接口返回 max=9', info.data.max === 9, info.data.max);
    check('单张上限仍为 2MB', info.data.maxSize === 2 * 1024 * 1024, info.data.maxSize);
    check('标签选项正常', Array.isArray(info.data.labels) && info.data.labels.length >= 4, info.data.labels);

    section('二、可上传 9 张，第 10 张被拒');
    let okCount = 0;
    for (let i = 1; i <= 9; i++) {
      const r = await post(assetId, i);
      if (r.status === 200 && r.data.image) okCount++;
    }
    check('第 1~9 张全部上传成功', okCount === 9, okCount);
    const now9 = await list(assetId);
    check('列表恰好 9 张', (now9.data.images || []).length === 9, (now9.data.images || []).length);
    const r10 = await post(assetId, 10);
    check('第 10 张被拒（400）', r10.status === 400, r10.status);
    check('提示写明最多 9 张', /最多 9 张/.test(String(r10.data.error || '')), r10.data.error);

    section('三、删除后名额释放');
    const firstId = (now9.data.images || [])[0].id;
    const del = await call('DELETE', '/api/assets/' + assetId + '/images/' + firstId);
    check('删除一张成功', del.status === 200, del.status);
    check('剩余 8 张', (await list(assetId)).data.images.length === 8);
    const again = await post(assetId, 11);
    check('再上传一张成功', again.status === 200, again.status);
    check('恢复到 9 张', (await list(assetId)).data.images.length === 9);
  } catch (e) {
    fail++;
    console.log('  ✗ 执行异常：' + (e && e.stack || e));
  } finally {
    section('清理');
    try {
      if (assetId) await call('DELETE', '/api/assets/' + assetId);
      if (unitId) await call('DELETE', '/api/units/' + unitId);
      console.log('  临时数据已清理');
    } catch (e) { console.log('  清理异常：' + e.message); }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
