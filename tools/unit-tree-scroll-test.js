'use strict';
/**
 * 回归：① 全系统滚动条统一（单位树 / 选择框 / 弹窗共用一套形状变量）
 *       ② 点选单位树节点时只刷新右侧内容，不重建单位树 DOM
 * 纯 Node，无数据库依赖；三端各自可跑（在各自项目根目录执行）。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const CORE = path.join(ROOT, 'web', 'src', '01-core.js');
const SHELL = path.join(ROOT, 'web', 'src', '02-shell.js');
const CSS = path.join(ROOT, 'web', 'src', 'styles.css');
const HTML = path.join(ROOT, 'web', 'index.html');

const coreSrc = fs.readFileSync(CORE, 'utf8');
const shellSrc = fs.readFileSync(SHELL, 'utf8');
const cssSrc = fs.readFileSync(CSS, 'utf8');
const htmlSrc = fs.existsSync(HTML) ? fs.readFileSync(HTML, 'utf8') : '';

let pass = 0, fail = 0;
function ok(c, m) { if (!c) throw new Error(m); }
function step(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { pass++; console.log('  ✓ ' + name); },
    (e) => { fail++; console.log('  ✗ ' + name + ' —— ' + e.message); }
  );
}

/* ---------- 从真实源码提取被测代码，避免测试与实现脱节 ---------- */
function extractScope(src) {
  const s = src.indexOf('const Scope = {');
  ok(s >= 0, '未找到 Scope 定义');
  const e = src.indexOf('\n};', s);
  ok(e > s, 'Scope 定义结尾未找到');
  return src.slice(s, e + 3);
}
function extractCallback(src) {
  const m = /Scope\.onChange\((\(reason\) => \{[\s\S]*?\n  \})\);/.exec(src);
  ok(m, '未找到 bindScope 的订阅回调');
  return m[1];
}
function extractHighlight(src) {
  const m = /function highlightUnitTree\(\) \{[\s\S]*?\n\}/.exec(src);
  ok(m, '未找到 highlightUnitTree');
  return m[0];
}

const scopeCtx = vm.createContext({
  console,
  localStorage: (() => {
    const store = {};
    return {
      getItem(k) { return k in store ? store[k] : null; },
      setItem(k, v) { store[k] = String(v); },
      removeItem(k) { delete store[k]; },
    };
  })(),
  Session: { user: { id: 1 }, isSysAdmin() { return true; } },
  API: { get: async () => ({}) },
});
const Scope = vm.runInContext(extractScope(coreSrc) + '\n;Scope;', scopeCtx);
const cbSrc = extractCallback(shellSrc);
const hiSrc = extractHighlight(shellSrc);

console.log('单位树：滚动条统一 + 点选不重绘 回归\n');

(async () => {
  /* ==================== 一、Scope 事件分类 ==================== */
  await step('Scope.emit 支持 reason 并原样透传给订阅者', () => {
    ok(/emit\(reason\)/.test(coreSrc), 'emit 未接收 reason');
    ok(/this\._subs\.slice\(\)\.forEach\(\(f\) => \{ try \{ f\(r\);/.test(coreSrc), 'emit 未把 reason 传给订阅者');
  });

  await step('Scope.set 切换单位时发出 reason=unit', () => {
    const got = [];
    Scope._subs = [(r) => got.push(r)];
    Scope.units = ['甲单位', '乙单位'];
    Scope.unit = '甲单位';
    Scope.set('乙单位');
    ok(got.length === 1 && got[0] === 'unit', 'set 未发出 unit：' + JSON.stringify(got));
    ok(Scope.unit === '乙单位', '单位未切换');
  });

  await step('Scope.set 对同单位 / 越权单位不发事件', () => {
    const got = [];
    Scope._subs = [(r) => got.push(r)];
    Scope.set('乙单位');
    Scope.set('不存在的单位');
    ok(got.length === 0, '不应发出事件：' + JSON.stringify(got));
  });

  await step('折叠 / 展开树发出 reason=tree（不是 unit）', () => {
    const got = [];
    Scope._subs = [(r) => got.push(r)];
    Scope.toggle();
    Scope.toggle();
    Scope.toggleNode('u1');
    ok(got.length === 3 && got.every((r) => r === 'tree'), '折叠事件类型不对：' + JSON.stringify(got));
  });

  await step('历史无参 emit() 传空 reason，订阅方按完整刷新兜底', () => {
    const got = [];
    Scope._subs = [(r) => got.push(r)];
    Scope.emit();
    ok(got.length === 1 && got[0] === '', '无参 emit 应传空串：' + JSON.stringify(got));
    Scope._subs = [];
  });

  /* ==================== 二、订阅回调：只刷右侧 ==================== */
  const counts = { tree: 0, hi: 0, go: 0 };
  let cb;
  const cbCtx = vm.createContext({
    console,
    curPageKey: 'dashboard',
    Scope: { onChange(fn) { cb = fn; } },
    renderUnitTree() { counts.tree++; },
    highlightUnitTree() { counts.hi++; },
    go() { counts.go++; },
  });
  const realCb = vm.runInContext('(' + cbSrc + ')', cbCtx);
  cb = realCb;

  await step('reason=unit：不重建单位树，只更新高亮 + 刷新右侧一次', () => {
    counts.tree = counts.hi = counts.go = 0;
    cb('unit');
    ok(counts.tree === 0, '点选单位仍调用了 renderUnitTree');
    ok(counts.hi === 1, '未调用 highlightUnitTree：' + counts.hi);
    ok(counts.go === 1, '右侧内容未刷新：' + counts.go);
  });

  await step('reason=unit 分支源码里确实没有 renderUnitTree', () => {
    const seg = cbSrc.slice(cbSrc.indexOf("reason === 'unit'"), cbSrc.indexOf('} else {'));
    ok(seg.includes("reason === 'unit'"), '缺少 unit 分支');
    ok(!seg.includes('renderUnitTree'), 'unit 分支仍在重建树');
    ok(seg.includes('go(curPageKey)'), 'unit 分支未刷新右侧');
  });

  await step('reason=tree：折叠 / 结构变化仍重建树', () => {
    counts.tree = counts.hi = counts.go = 0;
    cb('tree');
    ok(counts.tree === 1 && counts.go === 1 && counts.hi === 0, 'tree 分支行为不对：' + JSON.stringify(counts));
  });

  await step('无参 emit（单位管理改名兜底）：仍走完整刷新', () => {
    counts.tree = counts.hi = counts.go = 0;
    cb('');
    ok(counts.tree === 1 && counts.go === 1, '兜底分支未完整刷新：' + JSON.stringify(counts));
  });

  await step('curPageKey 为空时 unit 分支不报错、也不重建树', () => {
    cbCtx.curPageKey = null;
    counts.tree = counts.hi = counts.go = 0;
    cb('unit');
    ok(counts.tree === 0 && counts.hi === 1 && counts.go === 0, '空页面分支不对：' + JSON.stringify(counts));
    cbCtx.curPageKey = 'dashboard';
  });

  /* ==================== 三、高亮函数只切 class ==================== */
  await step('highlightUnitTree 只切换 .on，不 clear / appendChild / 改 innerHTML', () => {
    ok(!/clear\(|appendChild\(|innerHTML/.test(hiSrc), '高亮函数里含 DOM 重建操作');
    ok(hiSrc.includes("classList.toggle('on'"), '未切换 on 高亮');
    ok(hiSrc.includes('updateCrumb()'), '未同步面包屑');
  });

  await step('highlightUnitTree 实测：按 Scope.unit 更新每个节点高亮且不重建', () => {
    const toggles = [];
    let crumb = 0, clearN = 0, appendN = 0;
    const box = { id: 'utree' };
    const mk = (u) => ({
      dataset: { u },
      classList: { toggle(c, v) { toggles.push([u, c, !!v]); } },
    });
    const nodes = [mk('甲单位'), mk('乙单位')];
    const ctx = vm.createContext({
      console,
      Scope: { unit: '乙单位' },
      $: () => box,
      $$: () => nodes,
      updateCrumb() { crumb++; },
      clear() { clearN++; },
      appendChild() { appendN++; },
    });
    vm.runInContext(hiSrc, ctx);
    vm.runInContext('highlightUnitTree()', ctx);
    ok(toggles.length === 2, '高亮未作用于全部节点：' + toggles.length);
    ok(toggles[0][1] === 'on' && toggles[0][2] === false, '旧选中节点未取消高亮');
    ok(toggles[1][2] === true, '新选中节点未高亮');
    ok(crumb === 1 && clearN === 0 && appendN === 0, '发生了重建：crumb=' + crumb + ' clear=' + clearN + ' append=' + appendN);
  });

  await step('renderUnitTree 重建时保留 .ut-body 滚动位置', () => {
    ok(shellSrc.includes('const keepScroll = oldBody ? oldBody.scrollTop : 0;'), '未记录旧滚动位置');
    ok(shellSrc.includes('if (newBody && keepScroll) newBody.scrollTop = keepScroll;'), '未恢复滚动位置');
    const body = shellSrc.slice(shellSrc.indexOf('function renderUnitTree()'), shellSrc.indexOf('function highlightUnitTree()'));
    ok(body.indexOf('keepScroll') < body.indexOf('clear(box)'), '记录滚动位置必须发生在清空 DOM 之前');
  });

  /* ==================== 四、CSS 统一滚动条 ==================== */
  await step('统一形状变量：--sb-size 与两套 thumb 颜色', () => {
    ['--sb-size: 8px', '--sb-thumb:', '--sb-thumb-hover:', '--sb-thumb-dark:', '--sb-thumb-dark-hover:'].forEach((k) => {
      ok(cssSrc.includes(k), '缺少变量 ' + k);
    });
  });

  await step('全系统统一规则：Firefox thin + Chromium 8px 圆角透明轨道', () => {
    ok(cssSrc.includes('* { scrollbar-width: thin; scrollbar-color: var(--sb-thumb) transparent; }'), '缺少 Firefox 统一规则');
    ok(cssSrc.includes('*::-webkit-scrollbar { width: var(--sb-size); height: var(--sb-size); }'), '缺少 Chromium 统一尺寸');
    ok(cssSrc.includes('*::-webkit-scrollbar-thumb { background: var(--sb-thumb); border-radius: 4px; }'), '缺少统一 thumb');
    ok(cssSrc.includes('*::-webkit-scrollbar-track { background: transparent; }'), '缺少统一轨道');
  });

  await step('深色侧栏 / 登录页只换颜色，形状仍沿用全局规则', () => {
    ok(cssSrc.includes('.sidebar *::-webkit-scrollbar-thumb { background: var(--sb-thumb-dark); }'), '侧栏未用浅色 thumb');
    ok(cssSrc.includes('.login-wrap *::-webkit-scrollbar-thumb { background: var(--sb-thumb-dark); }'), '登录页未用浅色 thumb');
    const widths = cssSrc.match(/::-webkit-scrollbar \{[^}]*width:[^}]*\}/g) || [];
    ok(widths.length === 1 && widths[0].includes('var(--sb-size)'), '存在多套不同宽度的滚动条规则：' + JSON.stringify(widths));
  });

  await step('单位树不再单独写一套滚动条（与选择框共用）', () => {
    ok(!cssSrc.includes('.utree .ut-body::-webkit-scrollbar'), '单位树仍单独定义滚动条');
    ok(!cssSrc.includes('scrollbar-color: rgba(255, 255, 255, .22)'), '旧的硬编码颜色残留');
    const m = /\.utree \.ut-body \{([\s\S]*?)\}/.exec(cssSrc);
    ok(m && m[1].includes('overflow-y: auto') && m[1].includes('overscroll-behavior: contain'), '单位树可滚动 / 滚轮隔离被破坏');
  });

  await step('选择框样式未被破坏（.sel 仍存在且全局规则覆盖 select）', () => {
    ok(cssSrc.includes('.inp, .sel, .ta {'), '.sel 样式丢失');
    ok(/^\* \{ scrollbar-width: thin/m.test(cssSrc), '全局规则未覆盖原生 select 元素');
  });

  /* ==================== 五、前端产物 ==================== */
  await step('web/index.html 已内联新代码（需先 node tools/build.js）', () => {
    ok(htmlSrc.length > 0, 'index.html 不存在');
    ['--sb-size: 8px', "emit('unit')", "reason === 'unit'", 'function highlightUnitTree()', 'const keepScroll'].forEach((k) => {
      ok(htmlSrc.includes(k), 'index.html 缺少 ' + k);
    });
  });

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  if (fail) process.exit(2);
})();
