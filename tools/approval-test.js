'use strict';
/**
 * 资产变更审批隔离回归：临时库 + 临时端口 + 临时附件目录，不碰真实库与真实 data/。
 * 运行：node tools/approval-test.js
 */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');

const ROOT = path.join(__dirname, '..');
const DB = 'house_land_approval_it';
const PORT = 9036;
const BASE = 'http://127.0.0.1:' + PORT;
const FILE_DIR = path.join(os.tmpdir(), 'wb_approval_it_' + process.pid);
const PDF = 'JVBERi0xLjQKJSVFT0Y='; // %PDF-1.4 ... %%EOF

let pass = 0, fail = 0;
function ok(cond, msg) { if (!cond) throw new Error(msg); }
function step(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { pass++; console.log('  ✓ ' + name); },
    (e) => { fail++; console.log('  ✗ ' + name + ' —— ' + e.message); }
  );
}
function env(extra) {
  return Object.assign({}, process.env, {
    DB_NAME: DB, PORT: String(PORT), HOST: '127.0.0.1', APPROVAL_FILE_DIR: FILE_DIR,
  }, extra || {});
}
function run(script) {
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [script], { cwd: ROOT, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => { out += d.toString(); });
    p.stderr.on('data', (d) => { out += d.toString(); });
    p.on('close', (code) => code === 0 ? resolve(out) : reject(new Error(script + ' exit ' + code + ': ' + out.slice(-400))));
  });
}
async function waitReady(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try { const r = await fetch(BASE + '/api/health'); if (r.status) return; } catch (e) { /* 未就绪 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('服务未在 ' + ms + 'ms 内就绪');
}
async function api(method, pathname, body, token) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}),
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch (e) { data = text; }
  return { status: res.status, data, res };
}
async function login(username, password) {
  const r = await api('POST', '/api/auth/login', { username, password });
  ok(r.status === 200, '登录失败 ' + username + ': ' + JSON.stringify(r.data));
  return r.data.token || (r.data.data && r.data.data.token);
}
function dbCfg() {
  const c = { host: '127.0.0.1', port: 3306, user: 'root', password: '' };
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'dbconfig.json'), 'utf8'));
    if (j.host) c.host = j.host;
    if (j.port) c.port = Number(j.port);
    if (j.user) c.user = j.user;
    if (j.password !== undefined) c.password = j.password;
  } catch (e) { /* 用默认值 */ }
  return c;
}

(async () => {
  let conn = null, server = null;
  try {
    console.log('资产变更审批隔离回归（临时库 ' + DB + ' / 端口 ' + PORT + '）');

    /* ---------- 纯函数 ---------- */
    const approval = require('../server/lib/approval.js');
    await step('四项受控字段差异识别', async () => {
      const before = { useStatus: '自用', category: '办公用房', purpose: '办公', hasTitle: '有产权', area: 100, name: '甲' };
      const after = { useStatus: '出租', category: '办公用房', purpose: '商业', hasTitle: '有产权', area: 200, name: '乙' };
      const d = approval.diff(before, after);
      ok(d.length === 2, '差异数=' + d.length);
      ok(d[0].key === 'useStatus' && d[0].from === '自用' && d[0].to === '出租', JSON.stringify(d[0]));
      ok(d[1].key === 'purpose', JSON.stringify(d[1]));
      ok(!approval.hasProtectedChange(before, { area: 200, name: '乙' }), '非受控字段不应触发审批');
    });
    await step('patchOf 只保留白名单字段', async () => {
      const p = approval.patchOf([
        { key: 'useStatus', to: '出租' }, { key: 'area', to: 999 }, { key: 'hasTitle', to: '无产权' },
      ]);
      ok(JSON.stringify(p) === JSON.stringify({ useStatus: '出租', hasTitle: '无产权' }), JSON.stringify(p));
    });
    await step('附件白名单与文件头校验', async () => {
      const files = approval.decodeFiles([{ kind: '请示', name: 'a.pdf', data: PDF }]);
      ok(files.length === 1 && files[0].mime === 'application/pdf', JSON.stringify(files[0]));
      let threw = false;
      try { approval.decodeFiles([{ kind: '请示', name: 'a.exe', data: PDF }]); } catch (e) { threw = true; }
      ok(threw, '不支持的扩展名应拒绝');
      threw = false;
      try { approval.decodeFiles([{ kind: '请示', name: 'a.pdf', data: 'SGVsbG8=' }]); } catch (e) { threw = true; }
      ok(threw, '文件头与扩展名不符应拒绝');
    });
    await step('审批权限：上级单位管理员 / 系统管理员', async () => {
      const orgcache = require('../server/lib/orgcache.js');
      orgcache.all = () => [
        { id: 'u0', name: '市局机关', parent: '', shortName: '市局' },
        { id: 'u1', name: '第一分局', parent: 'u0', shortName: '一分局' },
        { id: 'u2', name: '第二分局', parent: 'u0', shortName: '二分局' },
      ];
      ok(approval.canApprove({ role: 'admin' }, { unit: '第一分局' }), '系统管理员应可审批');
      ok(approval.canApprove({ role: 'unitadmin', unitId: 'u0' }, { unit: '第一分局' }), '上级单位管理员应可审批');
      ok(!approval.canApprove({ role: 'editor', unitId: 'u0' }, { unit: '第一分局' }), '录入员不可审批');
      ok(!approval.canApprove({ role: 'unitadmin', unitId: 'u1' }, { unit: '第一分局' }), '本单位不可自审');
      ok(!approval.canApprove({ role: 'unitadmin', unitId: 'u2' }, { unit: '第一分局' }), '同级单位不可审批');
    });

    /* ---------- 临时库 + 服务 ---------- */
    fs.mkdirSync(FILE_DIR, { recursive: true });
    conn = await mysql.createConnection(Object.assign(dbCfg(), { multipleStatements: true }));
    await conn.query('DROP DATABASE IF EXISTS `' + DB + '`');
    await run('tools/init-db.js');
    server = spawn(process.execPath, ['server/server.js'], { cwd: ROOT, env: env(), stdio: ['ignore', 'pipe', 'pipe'] });
    server.stderr.on('data', (d) => process.stderr.write('[server] ' + d.toString()));
    await waitReady(20000);

    let admin, approver, applicant, peer, u1, u2;
    await step('建单位与用户', async () => {
      admin = await login('admin', 'admin123');
      const mkUnit = async (name, short, parent) => {
        const r = await api('POST', '/api/units', { name, shortName: short, parent: parent || '' }, admin);
        ok(r.status === 200, '建单位 ' + name + ' 失败: ' + JSON.stringify(r.data));
      };
      await mkUnit('市局机关', '市局', '');
      let units = await api('GET', '/api/units', undefined, admin);
      const top = (units.data.rows || []).find((x) => x.name === '市局机关');
      await mkUnit('第一分局', '一分局', top.id);
      await mkUnit('第二分局', '二分局', top.id);
      units = await api('GET', '/api/units', undefined, admin);
      const byName = (n) => (units.data.rows || []).find((x) => x.name === n);
      u1 = byName('第一分局'); u2 = byName('第二分局');
      ok(u1 && u2 && u1.parent === top.id, '单位层级不正确');
      const mk = async (username, role, unit) => {
        const r = await api('POST', '/api/users', {
          username, name: username, role, password: 'pass123456', unit: unit.name, unitId: unit.id,
        }, admin);
        ok(r.status === 200, '建用户 ' + username + ' 失败: ' + JSON.stringify(r.data));
      };
      await mk('approver', 'unitadmin', byName('市局机关'));
      await mk('applicant', 'unitadmin', u1);
      await mk('peer', 'editor', u2);
      approver = await login('approver', 'pass123456');
      applicant = await login('applicant', 'pass123456');
      peer = await login('peer', 'pass123456');
    });

    const assets = {};
    await step('管理员建测试资产', async () => {
      for (const key of ['a1', 'a2', 'a3']) {
        const r = await api('POST', '/api/assets', {
          name: '审批测试_' + key, unit: '第一分局', assetNo: 'AP-' + key,
          useStatus: '自用', category: '办公用房', purpose: '办公', hasTitle: '有产权', area: 100,
        }, admin);
        ok(r.status === 200, '建资产失败: ' + JSON.stringify(r.data));
        assets[key] = r.data.asset.id;
      }
    });

    let req1;
    await step('服务端拦截：下级直接改关键字段 / 直接删除均被拒', async () => {
      let r = await api('PUT', '/api/assets/' + assets.a1, { useStatus: '出租' }, applicant);
      ok(r.status === 428, '直接 PUT 状态应为 428，实际 ' + r.status);
      r = await api('DELETE', '/api/assets/' + assets.a1, undefined, applicant);
      ok(r.status === 428, '直接 DELETE 状态应为 428，实际 ' + r.status);
      r = await api('POST', '/api/assets/batch-delete', { ids: [assets.a1] }, applicant);
      ok(r.status === 428, '批量删除状态应为 428，实际 ' + r.status);
    });
    await step('缺要件不得提交', async () => {
      const r = await api('POST', '/api/change-requests', {
        assetId: assets.a1, action: 'update', changes: [{ key: 'useStatus', to: '出租' }], files: [],
      }, applicant);
      ok(r.status === 400, '空附件应 400，实际 ' + r.status);
    });
    await step('提交变更申请并上传要件', async () => {
      const r = await api('POST', '/api/change-requests', {
        assetId: assets.a1, action: 'update',
        changes: [{ key: 'useStatus', from: '自用', to: '出租' }, { key: 'area', to: 999 }],
        note: '出租给兄弟单位使用',
        files: [{ kind: '请示', name: 'qingshi.pdf', data: PDF }],
      }, applicant);
      ok(r.status === 200, '提交失败: ' + JSON.stringify(r.data));
      req1 = r.data.request;
      ok(req1.status === 'pending' && req1.changes.length === 1 && req1.changes[0].key === 'useStatus', JSON.stringify(req1));
      ok(req1.files.length === 1 && req1.files[0].kind === '请示', JSON.stringify(req1.files));
    });
    await step('同一资产重复申请被拒', async () => {
      const r = await api('POST', '/api/change-requests', {
        assetId: assets.a1, action: 'delete', files: [{ kind: '批复', name: 'b.pdf', data: PDF }],
      }, applicant);
      ok(r.status === 400, '重复申请应 400，实际 ' + r.status);
    });
    await step('台账置顶 + 待审批标记', async () => {
      const r = await api('GET', '/api/assets?pageSize=100&unit=' + encodeURIComponent('第一分局'), undefined, applicant);
      ok(r.status === 200, '列表失败');
      const first = (r.data.rows || [])[0];
      ok(first && first.id === assets.a1, '待审批资产未置顶：' + (first && first.name));
      ok(first.approvalStatus === 'pending' && first.approvalAction === 'update', JSON.stringify(first));
    });
    await step('审批权限按单位层级隔离', async () => {
      const r1 = await api('GET', '/api/change-requests', undefined, approver);
      ok(r1.data.rows.length === 1 && r1.data.rows[0].canApprove === true, JSON.stringify(r1.data.rows[0] || {}));
      const r2 = await api('GET', '/api/change-requests', undefined, applicant);
      ok(r2.data.rows.length === 1 && r2.data.rows[0].canApprove === false, '申请人不可审批');
      const r3 = await api('GET', '/api/change-requests', undefined, peer);
      ok(r3.data.rows.length === 0, '同级单位不应看到他人申请');
      let r = await api('POST', '/api/change-requests/' + req1.id + '/approve', {}, peer);
      ok(r.status === 403, '同级单位审批应 403，实际 ' + r.status);
      r = await api('GET', '/api/change-requests/' + req1.id + '/file/' + req1.files[0].id + '?token=' + encodeURIComponent(peer), undefined, peer);
      ok(r.status === 403, '同级单位下载附件应 403，实际 ' + r.status);
    });
    await step('要件可下载且内容正确', async () => {
      const res = await fetch(BASE + '/api/change-requests/' + req1.id + '/file/' + req1.files[0].id + '?token=' + encodeURIComponent(approver));
      ok(res.status === 200, '下载 status=' + res.status);
      const buf = Buffer.from(await res.arrayBuffer());
      ok(buf.toString('latin1', 0, 4) === '%PDF', '附件内容不符');
    });
    await step('拒绝：必须写理由，下级可见', async () => {
      let r = await api('POST', '/api/change-requests', {
        assetId: assets.a2, action: 'delete', files: [{ kind: '批复', name: 'b.pdf', data: PDF }],
      }, applicant);
      ok(r.status === 200, '提交删除申请失败');
      const id = r.data.request.id;
      r = await api('POST', '/api/change-requests/' + id + '/reject', { reason: '' }, approver);
      ok(r.status === 400, '空理由应 400，实际 ' + r.status);
      r = await api('POST', '/api/change-requests/' + id + '/reject', { reason: '材料不足，请补充批复原件' }, approver);
      ok(r.status === 200, '拒绝失败: ' + JSON.stringify(r.data));
      const list = await api('GET', '/api/change-requests?status=rejected', undefined, applicant);
      const row = (list.data.rows || []).find((x) => x.id === id);
      ok(row && row.status === 'rejected' && row.reason === '材料不足，请补充批复原件', JSON.stringify(row || {}));
      const still = await api('GET', '/api/assets/' + assets.a2, undefined, applicant);
      ok(still.status === 200, '拒绝后资产不应被删除');
    });
    await step('同意：变更真正落库，置顶高亮消失', async () => {
      const r = await api('POST', '/api/change-requests/' + req1.id + '/approve', {}, approver);
      ok(r.status === 200, '审批同意失败: ' + JSON.stringify(r.data));
      const a = await api('GET', '/api/assets/' + assets.a1, undefined, applicant);
      ok(a.data.asset.useStatus === '出租', '变更后状态=' + a.data.asset.useStatus);
      ok(Number(a.data.asset.area) === 100, '非受控字段不应被写入，area=' + JSON.stringify(a.data.asset.area));
      const list = await api('GET', '/api/assets?pageSize=100&unit=' + encodeURIComponent('第一分局'), undefined, applicant);
      ok(!(list.data.rows || []).some((x) => x.id === assets.a1 && x.approvalStatus === 'pending'), '仍显示待审批');
    });
    await step('同意删除：资产与附件记录一并清理', async () => {
      let r = await api('POST', '/api/change-requests', {
        assetId: assets.a3, action: 'delete', files: [{ kind: '党委会议纪要', name: 'jy.pdf', data: PDF }],
      }, applicant);
      ok(r.status === 200, '提交删除失败');
      const id = r.data.request.id;
      r = await api('POST', '/api/change-requests/' + id + '/approve', {}, approver);
      ok(r.status === 200, '同意删除失败: ' + JSON.stringify(r.data));
      const gone = await api('GET', '/api/assets/' + assets.a3, undefined, admin);
      ok(gone.status === 404, '资产未删除: ' + gone.status);
    });
    await step('前端已接入审批模块', async () => {
      const html = fs.readFileSync(path.join(ROOT, 'web', 'index.html'), 'utf8');
      ok(html.includes('07b-approval.js'), '未内联审批模块');
      ok(html.includes('数据变化'), '看板未接入数据变化');
      ok(html.includes('ap-pending'), '台账缺少待审批高亮样式');
    });
  } catch (e) {
    fail++; console.log('  ✗ 准备/执行失败 —— ' + e.stack);
  } finally {
    if (server) { try { server.kill(); } catch (e) { /* 忽略 */ } }
    if (conn) {
      try { await conn.query('DROP DATABASE IF EXISTS `' + DB + '`'); } catch (e) { /* 忽略 */ }
      try { await conn.end(); } catch (e) { /* 忽略 */ }
    }
    try { fs.rmSync(FILE_DIR, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
    console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败（临时库与临时附件目录已清理）');
    process.exit(fail ? 2 : 0);
  }
})();
