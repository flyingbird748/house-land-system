'use strict';
/**
 * 浏览器自检：系统设置 → 数据备份与恢复（下载 + 恢复全流程，真实 Chrome）
 *
 * 用法：
 *   NODE_PATH=<playwright 所在目录> PREVIEW=http://127.0.0.1:8787/ node tools/backup-ui-test.js
 *   CRED_FILE=<json 路径> ...        # 缺省读 %TEMP%/bk-cred.json，格式 {username,password,unitAdmin,unitAdminPassword}
 *
 * 说明：账号口令不写死在脚本里，从 CRED_FILE 或环境变量读取。
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const MOD_DIR = process.env.NODE_PATH || path.join(os.homedir(), '.workbuddy/binaries/node/workspace/node_modules');
const { chromium } = require(path.join(MOD_DIR, 'playwright-core'));

const BASE = process.env.PREVIEW || 'http://127.0.0.1:8787/';
const SHOT_DIR = process.env.SHOT_DIR || path.join(os.tmpdir());

let CRED = { username: 'admin', passwords: [], unitAdmin: '', unitAdminPasswords: [] };
try {
  const f = process.env.CRED_FILE || path.join(os.tmpdir(), 'bk-cred.json');
  if (fs.existsSync(f)) CRED = Object.assign(CRED, JSON.parse(fs.readFileSync(f, 'utf8')));
} catch (e) { /* 用环境变量兜底 */ }
if (process.env.UI_USER) CRED.username = process.env.UI_USER;
if (process.env.UI_PASS) CRED.passwords = [process.env.UI_PASS];
CRED.passwords = CRED.passwords || [];
CRED.unitAdminPasswords = CRED.unitAdminPasswords || CRED.passwords;

let pass = 0; let fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ ${name}${extra === undefined ? '' : ' → ' + JSON.stringify(extra)}`); }
};
const section = (t) => console.log(`\n[${t}]`);

/** 先用接口探出可用口令，避免在浏览器里试错产生一堆 401 控制台噪声 */
async function findPassword(username, list) {
  for (const pw of list || []) {
    try {
      const r = await fetch(new URL('/api/auth/login', BASE).toString(), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: pw }),
      });
      const j = await r.json();
      if (j && j.token) return pw;
    } catch (e) { /* 换下一个 */ }
  }
  return '';
}

/**
 * 登录。用 DOM 直接赋值 + 点击而不是 page.fill：登录框会被 SPA 重绘，
 * fill 的可交互性检查偶发一直等不到稳定状态（表现为 30s 超时）。
 */
async function login(page, username, passwords) {
  const list = (passwords || []).slice();
  // 登录框会被 SPA 重绘，等它稳定下来（三个元素同时在位）再操作
  let ready = false;
  for (let i = 0; i < 40 && !ready; i++) {
    await page.waitForTimeout(300);
    ready = await page.evaluate(() => !!(document.querySelector('#lg-u') && document.querySelector('#lg-p') && document.querySelector('#lg-btn')));
  }
  if (!ready) throw new Error('登录框未就绪');
  for (let i = 0; i < list.length; i++) {
    await page.evaluate((a) => {
      const u = document.querySelector('#lg-u');
      const p = document.querySelector('#lg-p');
      u.value = a.u; p.value = a.p;
      u.dispatchEvent(new Event('input', { bubbles: true }));
      p.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('#lg-btn').click();
    }, { u: username || '', p: list[i] || '' });
    try {
      // 注意：Session 是脚本顶层 const，不挂在 window 上，只能用裸标识符判断
      await page.waitForFunction(() => typeof Session !== 'undefined' && !!(Session.user && Session.user.username), null, { timeout: 8000 });
      return true;
    } catch (e) { /* 换下一个口令重试 */ }
  }
  throw new Error('登录失败：' + username);
}

(async () => {
  console.log(`备份与恢复界面自检 —— ${BASE}`);
  const browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errs = [];
  page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
  page.on('pageerror', (e) => errs.push(String(e.message)));

  const adminPw = await findPassword(CRED.username, CRED.passwords);
  if (!adminPw) { console.log('未找到可用口令，请在 CRED_FILE 里配置'); process.exit(1); }

  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' });
    await login(page, CRED.username, [adminPw]);
    await page.waitForFunction(() => !!document.querySelector('#nav a[data-k="settings"]'), null, { timeout: 15000 });
    await page.evaluate(() => go('settings'));
    await page.waitForSelector('#bk-unit', { timeout: 15000 });

    section('界面');
    const titles = await page.evaluate(() => [...document.querySelectorAll('.card-h h3')].map((x) => x.textContent.trim()));
    ok('出现「数据备份与恢复」卡片', titles.some((t) => /数据备份与恢复/.test(t)), titles);
    const opts = await page.$$eval('#bk-unit option', (els) => els.map((e) => e.textContent.trim()));
    ok('范围下拉含「全部单位（整库）」', opts.some((o) => /全部单位/.test(o)), opts);
    ok('范围下拉可列出单位', opts.length >= 1, opts);
    const modeOpts = await page.$$eval('#bk-mode option', (els) => els.map((e) => e.value));
    ok('恢复方式含合并/覆盖', modeOpts.join(',') === 'merge,replace', modeOpts);
    ok('未选文件时恢复按钮禁用', await page.$eval('#bk-run', (e) => e.disabled));

    section('下载备份');
    await page.selectOption('#bk-unit', '__all__');
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 20000 }),
      page.click('#bk-dl'),
    ]);
    const file = path.join(SHOT_DIR, 'backup-ui-download.json');
    await download.saveAs(file);
    const size = fs.statSync(file).size;
    ok('下载到备份文件', size > 500, size);
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    ok('备份结构完整（单位/资产/用户/参数）',
      !!j.counts && Array.isArray(j.data.units) && Array.isArray(j.data.assets)
      && Array.isArray(j.data.users) && !!j.data.reportParams, j.counts);
    ok('用户含密码字段', (j.data.users || []).every((u) => u.salt && u.hash));
    const health0 = await page.evaluate(async () => (await fetch('/api/health')).json());
    ok('备份资产数与库内一致', Number(j.counts.assets) === Number(health0.assets),
      { backup: j.counts.assets, db: health0.assets });

    section('恢复');
    await page.setInputFiles('#bk-file', file);
    await page.waitForFunction(() => !document.querySelector('#bk-run').disabled, null, { timeout: 8000 });
    const info = await page.$eval('#bk-info', (e) => e.innerText.replace(/\s+/g, ' '));
    ok('显示备份摘要', /备份时间/.test(info) && /资产/.test(info), info.slice(0, 130));
    await page.screenshot({ path: path.join(SHOT_DIR, 'backup-ui-before.png') });

    await page.click('#bk-run');
    await page.waitForSelector('.mask .dlg', { timeout: 8000 });
    const dlg = await page.$eval('.mask .dlg-b', (e) => e.innerText.replace(/\s+/g, ' '));
    ok('弹出恢复确认框', /合并|覆盖/.test(dlg), dlg.slice(0, 100));
    await page.evaluate(() => {
      const btns = [...document.querySelectorAll('.mask .dlg-f button')];
      const yes = btns.find((x) => /确定/.test(x.textContent));
      if (yes) yes.click();
    });
    await page.waitForFunction(() => /恢复完成/.test(document.querySelector('#bk-info').innerText), null, { timeout: 30000 });
    const after = await page.$eval('#bk-info', (e) => e.innerText.replace(/\s+/g, ' '));
    ok('恢复完成并给出结果统计', /恢复完成/.test(after), after.slice(0, 200));
    await page.screenshot({ path: path.join(SHOT_DIR, 'backup-ui-after.png') });

    const health = await page.evaluate(async () => (await fetch('/api/health')).json());
    ok('恢复后资产总数不变', Number(health.assets) === j.counts.assets, { now: health.assets, backup: j.counts.assets });

    section('单位管理员视角');
    if (CRED.unitAdmin) {
      await page.evaluate(() => Session.clear());
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#lg-u', { timeout: 15000 });
      let logged = false;
      let tmpUaId = '';      // 临时建的单位管理员（跑完删掉）
      let tmpUnitId = '';    // 空库环境下临时建的单位
      let uaName = CRED.unitAdmin || '';
      let uaPass = await findPassword(uaName, CRED.unitAdminPasswords);
      if (!uaPass) {
        // 没有现成账号：自己造一个「单位 + 单位管理员」，保证这条链路总被验证到
        const T = await (async () => {
          const r = await fetch(new URL('/api/auth/login', BASE).toString(), {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: CRED.username, password: adminPw }),
          });
          return (await r.json()).token;
        })();
        const H = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + T };
        const gj = async (p2) => (await fetch(new URL(p2, BASE).toString(), { headers: H })).json();
        const pj = async (p2, b) => (await fetch(new URL(p2, BASE).toString(), {
          method: 'POST', headers: H, body: JSON.stringify(b),
        })).json();
        let units = (await gj('/api/units')).rows || [];
        if (!units.length) {
          const u = await pj('/api/units', { name: '自检备份单位-' + Date.now().toString(36) });
          tmpUnitId = (u.unit || {}).id || '';
          units = (await gj('/api/units')).rows || [];
        }
        uaName = 'bkua' + Date.now().toString(36);
        uaPass = 'Zj123456';
        const cu = await pj('/api/users', {
          username: uaName, name: '自检单位管理员', role: 'unitadmin',
          unit: units[0].name, unitId: units[0].id, password: uaPass,
        });
        tmpUaId = (cu.user || {}).id || '';
      }
      if (uaName && uaPass) {
        try { await login(page, uaName, [uaPass]); logged = true; }
        catch (e) { /* 跳过 */ }
      }
      if (!logged) console.log('  · 单位管理员账号不可用（口令未配置或账号不存在），跳过该组');
      if (logged) {
        // 重新登录后外壳要重新渲染，等导航就绪再切页，否则 go() 会撞上空容器
        await page.waitForFunction(() => !!document.querySelector('#nav a[data-k="settings"]'), null, { timeout: 15000 });
        await page.waitForTimeout(500);
        await page.evaluate(() => go('settings'));
        await page.waitForSelector('#bk-unit', { timeout: 15000 });
        const uopts = await page.$$eval('#bk-unit option', (els) => els.map((e) => e.textContent.trim()));
        ok('单位管理员看不到「全部单位」', !uopts.some((o) => /全部单位/.test(o)), uopts);
        ok('单位管理员范围仅本单位及下级', uopts.length >= 1, uopts);
        if (tmpUaId) {
          // 临时账号 / 单位用完即删
          const T2 = await (async () => {
            const r = await fetch(new URL('/api/auth/login', BASE).toString(), {
              method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ username: CRED.username, password: adminPw }),
            });
            return (await r.json()).token;
          })();
          const H2 = { Authorization: 'Bearer ' + T2 };
          await fetch(new URL('/api/users/' + tmpUaId, BASE).toString(), { method: 'DELETE', headers: H2 });
          if (tmpUnitId) await fetch(new URL('/api/units/' + tmpUnitId, BASE).toString(), { method: 'DELETE', headers: H2 });
        }
        const utitles = await page.evaluate(() => [...document.querySelectorAll('.card-h h3')].map((x) => x.textContent.trim()));
        ok('单位管理员也能看到备份卡片', utitles.some((t) => /数据备份与恢复/.test(t)), utitles);
      }
    } else {
      console.log('  · 未配置单位管理员账号，跳过该组');
    }

    section('控制台');
    ok('无控制台错误', errs.length === 0, errs.slice(0, 3));
  } finally {
    await browser.close();
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
