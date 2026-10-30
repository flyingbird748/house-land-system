'use strict';
/**
 * 单位简称界面自检（真实 Chrome）：
 *   ① 新增单位弹窗有「单位简称」且必填；② 左侧单位树显示简称；③ 单位管理表同时列出全称与简称。
 * 用法：NODE_PATH=<playwright-core 目录> PREVIEW=http://127.0.0.1:8787/ node tools/unit-shortname-ui-test.js
 */
const path = require('path');
const NM = path.join('C:/Users/Rain_Drop/.workbuddy/binaries/node/workspace/node_modules', 'playwright-core');
const { chromium } = require(NM);
const BASE = process.env.PREVIEW || 'http://127.0.0.1:8789/';

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra === undefined ? '' : '  → ' + JSON.stringify(extra))); }
};

(async () => {
  const browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e.message)));

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    await page.waitForTimeout(300);
    ready = await page.evaluate(() => !!(document.querySelector('#lg-u') && document.querySelector('#lg-p') && document.querySelector('#lg-btn')));
  }
  let logged = false;
  for (const pw of ['admin123', 'admin123']) {
    await page.evaluate((p) => {
      const u = document.querySelector('#lg-u'); const x = document.querySelector('#lg-p');
      u.value = 'admin'; x.value = p;
      u.dispatchEvent(new Event('input', { bubbles: true }));
      x.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#lg-btn').click();
    }, pw);
    try {
      await page.waitForFunction(() => typeof Session !== 'undefined' && !!(Session.user && Session.user.username), null, { timeout: 8000 });
      logged = true; break;
    } catch (e) { /* 换口令 */ }
  }
  if (!logged) { console.log('登录失败'); await browser.close(); process.exit(1); }
  errors.length = 0;

  const tag = Date.now().toString(36);
  const FULL = '自检全称单位-' + tag;
  const SHORT = '自检简称-' + tag;

  // 建一个「全称 ≠ 简称」的单位，树里应当只看到简称
  const created = await page.evaluate(async (a) => {
    const r = await API.post('/api/units', { name: a.full, shortName: a.short });
    return (r && r.unit) ? r.unit.id : '';
  }, { full: FULL, short: SHORT });
  ok('创建带简称的单位', !!created);

  try {
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => typeof Session !== 'undefined' && !!(Session.user && Session.user.username), null, { timeout: 15000 });
    await page.waitForTimeout(800);

    /* ---- ① 单位树显示简称 ---- */
    const tree = await page.evaluate(() => [...document.querySelectorAll('#utree .ut-nm')].map((n) => n.textContent.trim()));
    ok('单位树显示简称', tree.indexOf(SHORT) >= 0, tree);
    ok('单位树不显示全称', tree.indexOf(FULL) < 0, tree);

    const tip = await page.evaluate((s) => {
      const n = [...document.querySelectorAll('#utree .ut-node')].find((x) => (x.querySelector('.ut-nm') || {}).textContent === s);
      return n ? (n.getAttribute('title') || '') : '';
    }, SHORT);
    ok('树节点悬停提示含全称', tip.indexOf(FULL) >= 0, tip);

    /* ---- ② 单位管理表：全称 + 简称两列 ---- */
    await page.waitForSelector('#nav a[data-k="units"]', { timeout: 15000 });
    await page.click('#nav a[data-k="units"]');
    await page.waitForSelector('table.tbl tbody tr', { timeout: 15000 });
    const heads = await page.evaluate(() => [...document.querySelectorAll('table.tbl thead th')].map((t) => t.textContent.trim()));
    ok('表头含「单位全称」', heads.indexOf('单位全称') >= 0, heads);
    ok('表头含「单位简称」', heads.indexOf('单位简称') >= 0, heads);

    const rowCells = await page.evaluate((s) => {
      const tr = [...document.querySelectorAll('table.tbl tbody tr')].find((x) => x.innerText.indexOf(s) >= 0);
      return tr ? [...tr.children].map((td) => td.textContent.trim()) : [];
    }, SHORT);
    ok('行里同时列出全称与简称', rowCells.indexOf(FULL) >= 0 && rowCells.indexOf(SHORT) >= 0, rowCells);

    /* ---- ③ 新增单位弹窗：简称必填 ---- */
    await page.click('.card-h .acts .btn.pri');
    await page.waitForSelector('#nu-s', { timeout: 10000 });
    const label = await page.evaluate(() => {
      const el = document.querySelector('#nu-s');
      return el ? (el.closest('.field') || {}).innerText || '' : '';
    });
    ok('弹窗有「单位简称」且标注必填', /单位简称/.test(label) && /\*/.test(label), label.slice(0, 60));

    // 只填全称、简称留空 → 保存应被拦下
    await page.evaluate(() => {
      document.querySelector('#nu-n').value = '自检空简称-' + Date.now().toString(36);
      document.querySelector('#nu-n').dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#nu-s').value = '';
      document.querySelector('#nu-s').dispatchEvent(new Event('input', { bubbles: true }));
    });
    await page.click('.dlg-f .btn.pri');
    await page.waitForTimeout(600);
    const errText = await page.evaluate(() => (document.querySelector('#nu-err') || {}).textContent || '');
    ok('简称留空时提示「请填写单位简称」', /简称/.test(errText), errText);
    const stillOpen = await page.evaluate(() => !!document.querySelector('#nu-s'));
    ok('校验未通过时不关闭弹窗', stillOpen);

    await page.screenshot({ path: 'data/shots/41-unit-shortname.png' });
    ok('无控制台错误', errors.length === 0, errors.slice(0, 3));
  } finally {
    // 关掉可能还开着的弹窗
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('.dlg-f .btn')].find((x) => x.textContent.trim() === '取消');
      if (b) b.click();
    }).catch(() => {});
    if (created) await page.evaluate(async (id) => { await API.del('/api/units/' + id); }, created);
    const left = await page.evaluate(async () => ((await API.get('/api/units')).rows || []).filter((u) => /^自检/.test(u.name)).map((u) => u.name));
    ok('临时单位已清理', left.length === 0, left);
    await browser.close();
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('异常：', e); process.exit(1); });
