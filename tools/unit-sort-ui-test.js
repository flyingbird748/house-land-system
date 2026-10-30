'use strict';
/**
 * 单位排序界面自检（真实 Chrome）：单位管理页 ▲▼ 调整顺序，左侧单位树立即同步。
 * 用法：NODE_PATH=<playwright-core 目录> PREVIEW=http://127.0.0.1:8787/ node tools/unit-sort-ui-test.js
 */

/** 浏览器验证：单位管理页 ▲▼ 调整顺序，左侧单位树立即同步 */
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
  await page.waitForSelector('#lg-u', { timeout: 20000 });
  // 逐个尝试口令（Session 是顶层 const，不挂 window，只能用裸标识符判断）
  const pws = ['kcfft936', 'admin123'];
  let logged = false;
  for (let i = 0; i < 40 && !logged; i++) {
    await page.waitForTimeout(300);
    logged = await page.evaluate(() => !!(document.querySelector('#lg-u') && document.querySelector('#lg-p') && document.querySelector('#lg-btn')));
  }
  for (const pw of pws) {
    await page.evaluate((a) => {
      const u = document.querySelector('#lg-u'); const x = document.querySelector('#lg-p');
      u.value = 'admin'; x.value = a;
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

  errors.length = 0;   // 登录试错口令产生的 401 不计入
  await page.waitForSelector('#nav a[data-k="units"]', { timeout: 15000 });

  // 空库（如 house-land-system 演示库）没有单位可排序，临时造两个，跑完删掉
  const tmpIds = await page.evaluate(async () => {
    const n0 = ((await API.get('/api/units')).rows || []).length;
    if (n0 >= 2) return [];
    const ids = [];
    for (const n of ['自检排序甲', '自检排序乙']) {
      const r = await API.post('/api/units', { name: n });
      if (r && r.unit) ids.push(r.unit.id);
    }
    return ids;
  });

  await page.click('#nav a[data-k="units"]');
  await page.waitForSelector('table.tbl tbody tr', { timeout: 15000 });

  const treeOrder = () => page.evaluate(() => [...document.querySelectorAll('#utree .ut-nm')].map((n) => n.textContent.trim()));
  const tableOrder = () => page.evaluate(() => [...document.querySelectorAll('table.tbl tbody tr')]
    .map((tr) => tr.children[1].textContent.trim().replace(/^[└\s]*/, '').replace(/\s*上级$/, '')));

  const tree0 = await treeOrder();
  const tbl0 = await tableOrder();
  console.log('  初始单位树：', JSON.stringify(tree0));
  console.log('  初始表格  ：', JSON.stringify(tbl0));
  ok('单位树与表格顺序一致', JSON.stringify(tree0) === JSON.stringify(tbl0), { tree0, tbl0 });

  // 找一个「有同级兄弟」的单位（第二个子单位）做上移
  const target = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('table.tbl tbody tr')];
    const hit = rows.find((tr) => tr.querySelector('[data-up]') && !tr.querySelector('[data-up].muted'));
    return hit ? hit.children[1].textContent.trim().replace(/^[└\s]*/, '').replace(/\s*上级$/, '') : '';
  });
  console.log('  上移对象：', target);
  ok('存在可上移的单位', !!target);

  const idxBefore = tbl0.indexOf(target);
  await page.click(`table.tbl tbody tr:nth-child(${idxBefore + 1}) [data-up]`);
  await page.waitForTimeout(1500);

  const tree1 = await treeOrder();
  const tbl1 = await tableOrder();
  console.log('  上移后表格：', JSON.stringify(tbl1));
  console.log('  上移后树  ：', JSON.stringify(tree1));
  ok('表格顺序已变化', JSON.stringify(tbl1) !== JSON.stringify(tbl0), { tbl0, tbl1 });
  ok('单位树同步刷新', JSON.stringify(tree1) === JSON.stringify(tbl1), { tree1, tbl1 });
  ok('该单位在树里前移了一位', tree1.indexOf(target) === tree0.indexOf(target) - 1,
    { before: tree0.indexOf(target), after: tree1.indexOf(target) });

  // 还原
  const idxAfter = tbl1.indexOf(target);
  await page.click(`table.tbl tbody tr:nth-child(${idxAfter + 1}) [data-dn]`);
  await page.waitForTimeout(1500);
  const tree2 = await treeOrder();
  ok('下移后顺序还原', JSON.stringify(tree2) === JSON.stringify(tree0), { tree0, tree2 });

  ok('无控制台错误', errors.length === 0, errors.slice(0, 3));
  await page.screenshot({ path: 'data/shots/40-unit-sort.png', fullPage: false });

  // 清掉临时单位
  if (tmpIds && tmpIds.length) {
    await page.evaluate(async (ids) => {
      for (const id of ids) await API.del('/api/units/' + id);
    }, tmpIds);
    const left = await page.evaluate(async () => ((await API.get('/api/units')).rows || []).filter((u) => /^自检/.test(u.name)).length);
    ok('临时单位已清理', left === 0, left);
  }

  await browser.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('异常：', e); process.exit(1); });
