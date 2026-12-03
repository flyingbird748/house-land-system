'use strict';
/* ============================================================
 *  admin —— 用户管理 / 单位管理 / 操作日志
 * ============================================================ */

function guard(root, perm) {
  if (Session.can(perm)) return false;
  root.appendChild(h('<div class="empty"><div class="ic">⛔</div><div>当前角色无权访问此页面</div></div>'));
  return true;
}

/* ------------------------------ 单位 ↔ 用户 通用工具 ------------------------------ */

/** 当前用户是否有权管理目标用户：系统管理员全部；其余仅本单位及下级单位的非管理员账号 */
function canManageUser(u) {
  if (Session.isSysAdmin()) return true;
  if (!u || u.role === 'admin') return false;
  if (!Session.myUnit()) return true;
  return Scope.units.indexOf(u.unit || '') >= 0;
}

/** 可分配的单位（系统管理员可留空 = 全部单位；其余为本单位及下级），带层级缩进 */
function unitOptions(selected, allowEmpty) {
  const out = [];
  if (allowEmpty) {
    out.push(`<option value="" ${!selected ? 'selected' : ''}>（全部单位 · 仅系统管理员）</option>`);
  }
  const walk = (arr, depth) => (arr || []).forEach((n) => {
    const pad = depth ? '　'.repeat(depth) + '└ ' : '';
    out.push(`<option value="${esc(n.name)}" ${n.name === selected ? 'selected' : ''}>${pad}${esc(n.name)}</option>`);
    walk(n.children || [], depth + 1);
  });
  walk(Scope.tree, 0);
  if (!out.length) out.push('<option value="">（暂无可选单位）</option>');
  return out.join('');
}

/* ------------------------------ 批量新增（Excel 模板） ------------------------------ */

const BATCH_COLS = {
  users: ['用户名', '姓名（单位简称）', '角色', '所属单位（单位全称）', '初始密码'],
  units: ['单位全称（必填）', '单位简称（必填）', '上级单位（必填）', '单位代码（非必填）'],
};

/** 用户 / 单位管理页共用：选模板 → 预览逐行校验 → 确认导入 */
function batchDialog(kind, done) {
  const isUser = kind === 'users';
  const cols = BATCH_COLS[kind];
  const state = { rows: [], fileName: '', total: 0, valid: 0, headerRow: 1, busy: false };
  const body = h(`<div>
    <div class="set-note">
      按模板填写后选择 Excel 文件（.xlsx / .xls）。列顺序可以不同，系统按表头文字自动识别；表头在前几行也能找到。
      <b>先预览校验，确认无误再导入</b>，有问题的行会被跳过，不影响其它行。
      <br>· ${isUser
        ? '角色可填「系统管理员 / 单位管理员 / 数据录入员 / 只读浏览员」或 admin / unitadmin / editor / viewer；初始密码留空则用 123456。'
        : '上级单位填全称或简称，须已登记，或写在同一文件更靠前的行（系统按顺序创建）；留空为顶级单位。'}
    </div>
    <div class="set-row" style="flex-wrap:wrap;gap:10px;margin-top:10px">
      <button class="btn sm" id="bt-tpl">下载模板</button>
      <button class="btn sm" id="bt-pick">选择 Excel 文件</button>
      <input type="file" id="bt-file" accept=".xlsx,.xlsm,.xls" style="display:none">
      <span class="muted" id="bt-name" style="font-size:12px">未选择文件</span>
    </div>
    <div class="err" style="color:var(--danger);font-size:12px;min-height:18px;margin-top:6px" id="bt-err"></div>
    <div id="bt-preview" style="margin-top:8px"></div>
  </div>`);
  const err = $('#bt-err', body);
  const pv = $('#bt-preview', body);
  const fileInput = $('#bt-file', body);

  function renderPreview() {
    if (!state.rows.length) {
      pv.innerHTML = '<div class="empty">请先选择 Excel 文件进行预览</div>';
      return;
    }
    const head = cols.map((c) => `<th style="white-space:nowrap">${esc(c)}</th>`).join('');
    const rows = state.rows.map((r) => {
      const d = r.data || {};
      const cells = isUser
        ? [d.username, d.name, d.role, d.unit, d.password && d.password !== '123456' ? '••••••' : '默认 123456']
        : [d.name, d.shortName, d.parentName, d.code];
      const status = r.ok
        ? '<span class="tag g">可导入</span>'
        : '<span class="tag n">跳过</span>';
      return `<tr${r.ok ? '' : ' style="opacity:.66"'}><td class="mono">${r.line}</td>`
        + cells.map((c) => `<td>${esc(c == null ? '' : String(c))}</td>`).join('')
        + `<td>${status}${r.ok ? '' : `<div style="color:var(--danger);font-size:11px;margin-top:3px;max-width:220px">${esc((r.errors || []).join('；'))}</div>`}</td></tr>`;
    }).join('');
    pv.innerHTML = `<div class="muted" style="font-size:12px;margin-bottom:6px">
        ${esc(state.fileName)} ｜ 表头第 ${state.headerRow} 行 ｜ 共 <b>${state.total}</b> 行，
        可导入 <b>${state.valid}</b> 行，跳过 <b>${state.total - state.valid}</b> 行
      </div>
      <div class="tbl-wrap" style="max-height:320px;overflow:auto"><table class="tbl">
        <thead><tr><th>行号</th>${head}<th>状态</th></tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`;
  }

  on($('#bt-tpl', body), 'click', async () => {
    try {
      await downloadAuth('/api/batch-template?kind=' + kind,
        isUser ? '批量新增用户模板.xlsx' : '批量新增单位模板.xlsx');
      toast('模板已下载', 'ok');
    } catch (e) { err.textContent = e.message; }
  });
  on($('#bt-pick', body), 'click', () => fileInput.click());
  on(fileInput, 'change', async () => {
    const f = fileInput.files[0];
    if (!f) return;
    err.textContent = '';
    $('#bt-name', body).textContent = f.name;
    pv.innerHTML = '<div class="empty">解析中…</div>';
    try {
      const buf = await f.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = '';
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      const r = await API.post('/api/' + kind + '/batch', { fileName: f.name, content: btoa(bin) });
      state.rows = r.rows || [];
      state.total = r.total || 0;
      state.valid = r.valid || 0;
      state.headerRow = r.headerRow || 1;
      state.fileName = f.name;
      renderPreview();
    } catch (e) {
      pv.innerHTML = '';
      err.textContent = e.message;
    }
  });
  renderPreview();

  modal({
    title: isUser ? '批量新增用户' : '批量新增单位',
    bodyNode: body, size: 'wide',
    buttons: [
      { text: '取消' },
      {
        text: '确认导入', cls: 'pri', onClick: async (close) => {
          const usable = state.rows.filter((r) => r.ok).map((r) => r.data);
          if (!usable.length) { err.textContent = '没有可导入的行，请先选择文件并检查校验结果'; return; }
          if (state.busy) return;
          state.busy = true;
          try {
            const r = await API.post('/api/' + kind + '/batch', { rows: usable });
            if (r.failed && r.failed.length) {
              toast(`已新增 ${r.created} 条，失败 ${r.failed.length} 条`, 'err');
              err.textContent = '失败明细：' + r.failed.map((x) => `第${x.line}行 ${x.name}：${x.reason}`).join('；');
            } else {
              toast(`已新增 ${r.created} 条`, 'ok');
              close();
              await Session.loadOptions(true).catch(() => {});
              done && done();
            }
          } catch (e) { err.textContent = e.message; }
          finally { state.busy = false; }
        },
      },
    ],
  });
}

/* ------------------------------ 用户管理 ------------------------------ */

Pages.users = {
  title: '用户管理',
  render(root) {
    if (guard(root, 'user')) return;
    const wrap = h('<div class="card"><div class="card-h"><h3>系统用户</h3><div class="spacer"></div><div class="acts"></div></div><div class="card-b tight"><div class="tbl-wrap"></div></div></div>');
    root.appendChild(wrap);
    const box = $('.tbl-wrap', wrap);

    const add = h('<button class="btn pri sm">＋ 新增用户</button>');
    on(add, 'click', () => editUser(null, load));
    const batch = h('<button class="btn sm">⇪ 批量新增用户</button>');
    on(batch, 'click', () => batchDialog('users', load));
    $('.acts', wrap).appendChild(batch);
    $('.acts', wrap).appendChild(add);

    async function load() {
      box.innerHTML = '<div class="empty">加载中…</div>';
      try {
        const r = await API.get('/api/users');
        render(r.rows, r.roles);
      } catch (e) {
        box.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      }
    }

    function render(rows, roles) {
      clear(box);
      const tbl = h(`<table class="tbl"><thead><tr>
        <th>用户名</th><th>姓名</th><th>角色</th><th>所属单位</th><th>数据范围</th><th>最后登录</th><th>状态</th><th class="right">操作</th>
      </tr></thead><tbody></tbody></table>`);
      const tb = $('tbody', tbl);
      rows.forEach((u) => {
        const sys = u.role === 'admin';
        const scopeTxt = sys ? '全部单位' : (u.unit ? `本单位 + 下级（下级只读）` : '未绑定（全部单位）');
        tb.appendChild(h(`<tr>
          <td class="mono">${esc(u.username)}</td>
          <td>${esc(u.name)}</td>
          <td><span class="tag ${sys ? 'b' : u.role === 'unitadmin' ? 'c' : u.role === 'editor' ? 'g' : 'n'}">${esc(u.roleLabel || u.role)}</span></td>
          <td>${esc(u.unit || '-')}</td>
          <td class="muted">${esc(scopeTxt)}</td>
          <td class="muted">${esc(u.lastLoginAt ? fmt.rel(u.lastLoginAt) : '从未登录')}</td>
          <td>${u.disabled ? '<span class="tag r">已停用</span>' : '<span class="tag g">正常</span>'}</td>
          <td class="right act">
            ${canManageUser(u) ? `<span class="link" data-e="${u.id}">编辑</span>` : '<span class="muted">无权管理</span>'}
            ${canManageUser(u) ? `<span class="link" data-p="${u.id}">重置密码</span>` : ''}
            ${canManageUser(u) && u.id !== Session.user.id ? `<span class="link ${u.disabled ? '' : 'dg'}" data-d="${u.id}">${u.disabled ? '启用' : '停用'}</span>` : ''}
            ${canManageUser(u) && u.id !== Session.user.id ? `<span class="link dg" data-x="${u.id}">删除</span>` : ''}
          </td>
        </tr>`));
      });
      box.appendChild(tbl);
      $$('[data-e]', box).forEach((n) => on(n, 'click', () => editUser(rows.find((x) => x.id === n.dataset.e), load)));
      $$('[data-p]', box).forEach((n) => on(n, 'click', () => resetPwd(rows.find((x) => x.id === n.dataset.p))));
      $$('[data-d]', box).forEach((n) => on(n, 'click', async () => {
        const u = rows.find((x) => x.id === n.dataset.d);
        try { await API.put('/api/users/' + u.id, { disabled: !u.disabled }); toast('已更新状态', 'ok'); load(); }
        catch (e) { toast(e.message, 'err'); }
      }));
      $$('[data-x]', box).forEach((n) => on(n, 'click', async () => {
        const u = rows.find((x) => x.id === n.dataset.x);
        if (!await confirmDlg(`确定删除用户 <b>${esc(u.username)}</b> 吗？`)) return;
        try { await API.del('/api/users/' + u.id); toast('已删除', 'ok'); load(); }
        catch (e) { toast(e.message, 'err'); }
      }));
    }
    load();
  },
};

function editUser(u, done) {
  const isNew = !u;
  const roles = (Session.options && Session.options.roles) || {};
  const sysOnly = (Session.options && Session.options.systemOnlyRoles) || ['admin'];
  const isSys = Session.isSysAdmin();
  // 非系统管理员不能授予 / 变更系统管理员角色
  const roleKeys = Object.keys(roles).filter((k) => isSys || sysOnly.indexOf(k) < 0);
  const allowEmpty = isSys && (isNew || u.role === 'admin');
  modal({
    title: isNew ? '新增用户' : '编辑用户：' + u.username,
    body: `
      <div class="field"><label>用户名</label><input class="inp" id="eu-u" value="${esc(u ? u.username : '')}" ${isNew ? '' : 'disabled'}></div>
      <div class="field"><label>姓名</label><input class="inp" id="eu-n" value="${esc(u ? u.name : '')}"></div>
      <div class="field"><label>角色</label><select class="sel" id="eu-r">
        ${roleKeys.map((k) => `<option value="${k}" ${u && u.role === k ? 'selected' : ''}>${esc(roles[k].label)}</option>`).join('')}
      </select>
        <div class="muted" style="font-size:11.5px;margin-top:4px" id="eu-rt"></div>
      </div>
      <div class="field"><label>所属单位（决定可见范围：本单位可改，下级单位只读）</label>
        <select class="sel" id="eu-t">${unitOptions(u ? (u.unit || '') : Session.myUnit(), allowEmpty)}</select>
      </div>
      <div class="field"><label>${isNew ? '初始密码' : '重置密码（留空不修改）'}</label><input class="inp" id="eu-p" type="text" value="${isNew ? '123456' : ''}"></div>
      <div class="err" style="color:var(--danger);font-size:12px;min-height:16px" id="eu-err"></div>`,
    buttons: [
      { text: '取消' },
      {
        text: '保存', cls: 'pri', onClick: async (close) => {
          const data = { name: $('#eu-n').value.trim(), role: $('#eu-r').value, unit: $('#eu-t').value };
          if (isNew) { data.username = $('#eu-u').value.trim(); data.password = $('#eu-p').value.trim(); }
          else if ($('#eu-p').value.trim()) data.password = $('#eu-p').value.trim();
          try {
            if (isNew) await API.post('/api/users', data);
            else await API.put('/api/users/' + u.id, data);
            toast('已保存', 'ok'); close(); done && done();
          } catch (e) { $('#eu-err').textContent = e.message; }
        },
      },
    ],
  });
  const syncRoleTip = () => {
    const r = $('#eu-r').value;
    const el = $('#eu-rt');
    if (!el) return;
    el.textContent = r === 'admin'
      ? '系统管理员：可见并可修改全部单位数据，可管理用户与单位层级。'
      : '单位管理员 / 普通用户：本单位可查看修改，下级单位仅可查看（只读）。';
  };
  on($('#eu-r'), 'change', syncRoleTip);
  syncRoleTip();
}

function resetPwd(u) {
  modal({
    title: '重置密码：' + u.username,
    body: `<div class="field"><label>新密码（至少 6 位）</label><input class="inp" id="rp-p" value="123456"></div>
      <div class="err" style="color:var(--danger);font-size:12px;min-height:16px" id="rp-err"></div>`,
    buttons: [
      { text: '取消' },
      {
        text: '确定', cls: 'pri', onClick: async (close) => {
          const p = $('#rp-p').value.trim();
          if (p.length < 6) { $('#rp-err').textContent = '密码至少 6 位'; return; }
          try {
            await API.put('/api/users/' + u.id, { password: p });
            toast('密码已重置', 'ok'); close();
          } catch (e) { $('#rp-err').textContent = e.message; }
        },
      },
    ],
  });
}

/* ------------------------------ 单位管理 ------------------------------ */

Pages.units = {
  title: '单位管理',
  render(root) {
    if (guard(root, 'unit')) return;
    const wrap = h('<div class="card"><div class="card-h"><h3>单位层级（上级 / 下级）</h3><div class="spacer"></div><div class="acts"></div></div><div class="card-b tight"><div class="tbl-wrap"></div></div></div>');
    root.appendChild(wrap);
    const box = $('.tbl-wrap', wrap);
    let rows = [];

    const canOrder = Session.isSysAdmin();
    const add = h('<button class="btn pri sm">＋ 新增单位</button>');
    on(add, 'click', () => editUnit(null, rows, load));
    const batch = h('<button class="btn sm">⇪ 批量新增单位</button>');
    on(batch, 'click', () => batchDialog('units', load));
    if (canOrder) {
      const save = h('<button class="btn pri sm">💾 保存序号设置</button>');
      on(save, 'click', () => saveSeq());
      $('.acts', wrap).appendChild(h('<span class="muted" style="font-size:11.5px;margin-right:10px">序号在同一上级内生效；改完点「保存序号设置」，单位树与报告参数同步更新（▲▼ 会把同级序号重排为 1、2、3…）</span>'));
      $('.acts', wrap).appendChild(save);
    } else {
      $('.acts', wrap).appendChild(h('<span class="muted" style="font-size:11.5px;margin-right:10px">序号由系统管理员设置；▲▼ 调整同级顺序</span>'));
    }
    $('.acts', wrap).appendChild(batch);
    $('.acts', wrap).appendChild(add);

    /** 系统管理员：录入的每个序号原样保存为 sort，各处按 sort 升序排 */
    async function saveSeq() {
      const ins = $$('[data-seq]', box);
      if (!ins.length) { toast('单位列表尚未加载完成', 'err'); return; }
      const orders = [];
      for (const n of ins) {
        const raw = String(n.value).trim();
        const seq = Number(raw);
        n.classList.remove('bad');
        if (raw === '' || !Number.isInteger(seq) || seq < 0 || seq > 999999) {
          n.classList.add('bad'); n.focus();
          toast('序号请填 0 ~ 999999 的整数', 'err');
          return;
        }
        orders.push({ id: n.dataset.seq, seq });
      }
      try {
        const r = await API.post('/api/units/order', { orders });
        await load();                     // 内部会 Scope.refresh() + renderUnitTree()
        await Session.loadOptions(true);  // 单位下拉等一并更新
        toast(`序号已保存：共 ${r.total} 个单位，更新 ${r.updated} 个；单位树与报告参数已同步`, 'ok');
      } catch (e) { toast(e.message, 'err'); }
    }

    async function load() {
      box.innerHTML = '<div class="empty">加载中…</div>';
      try {
        const us = await API.get('/api/units');
        rows = us.rows || [];
        render(rows);
        // 单位有增删 / 层级变动时同步左侧单位树
        await Scope.refresh();
        // 当前单位被删除 / 改名后：没有「全部单位」可退回，直接落到第一个可见单位
        if (Scope.unit && Scope.units.indexOf(Scope.unit) < 0) {
          Scope.unit = Scope.units[0] || '';
          if (Scope.unit) localStorage.setItem(Scope.key(), Scope.unit);
          Scope.emit();
        } else renderUnitTree();
      } catch (e) { box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
    }

    /** 由扁平行构建「本单位 + 全部下级」的合计条数 */
    function subtreeCount(list) {
      const kids = new Map();
      list.forEach((u) => {
        const p = u.parent || '';
        if (!kids.has(p)) kids.set(p, []);
        kids.get(p).push(u);
      });
      const total = {};
      const walk = (u) => {
        let s = u.assetCount || 0;
        (kids.get(u.id) || []).forEach((c) => { s += walk(c); });
        total[u.id] = s;
        return s;
      };
      list.filter((u) => !u.parent).forEach(walk);
      list.forEach((u) => { if (total[u.id] === undefined) total[u.id] = u.assetCount || 0; });
      return total;
    }

    function render(list) {
      clear(box);
      if (!list.length) { box.appendChild(h('<div class="empty"><div class="ic">⚑</div><div>尚未登记任何单位</div></div>')); return; }
      const sums = subtreeCount(list);
      const byId = {};
      list.forEach((u) => { byId[u.id] = u; });
      // 按层级排序输出：父在前、子紧随其后
      const ordered = [];
      const walk = (parentId, depth) => {
        const sibs = list.filter((u) => (u.parent || '') === parentId)
          .sort((a, b) => (a.sort || 0) - (b.sort || 0) || String(a.name).localeCompare(String(b.name), 'zh-CN'));
        // 记下同级的位次，用于渲染「上移 / 下移」（首尾禁用）
        sibs.forEach((u, i) => { ordered.push({ u, depth, sib: i, sibCount: sibs.length }); walk(u.id, depth + 1); });
      };
      walk('', 0);

      const tbl = h(`<table class="tbl"><thead><tr><th style="width:88px" title="同一上级下按此序号升序排列，可跳号；由系统管理员录入并保存">序号</th><th>单位全称</th><th>单位简称</th><th>上级单位</th><th>代码</th>
        <th class="right">本单位</th><th class="right">含下级</th><th class="right">操作</th></tr></thead><tbody></tbody></table>`);
      const tb = $('tbody', tbl);
      ordered.forEach(({ u, depth, sib, sibCount }, i) => {
        const hasKid = list.some((x) => x.parent === u.id);
        const upBtn = sib > 0
          ? `<span class="link" data-up="${u.id}" title="上移（同级第 ${sib} → ${sib + 1} 位）">▲</span>`
          : '<span class="muted" title="已是同级第一个">▲</span>';
        const dnBtn = sib < sibCount - 1
          ? `<span class="link" data-dn="${u.id}" title="下移（同级第 ${sib + 1} → ${sib + 2} 位）">▼</span>`
          : '<span class="muted" title="已是同级最后一个">▼</span>';
        tb.appendChild(h(`<tr>
          <td>${canOrder
            ? `<input class="inp seq-inp" type="number" min="0" max="999999" step="1" data-seq="${esc(u.id)}" value="${Number(u.sort) || 0}" title="同级单位内按此序号升序">`
            : `<span class="muted mono">${Number(u.sort) || 0}</span>`}</td>
          <td style="padding-left:${10 + depth * 16}px">${depth ? '<span class="muted">└ </span>' : ''}${esc(u.name)}${hasKid ? ' <span class="tag n">上级</span>' : ''}</td>
          <td>${esc(u.shortName || u.name)}</td>
          <td class="muted">${esc(u.parentName || '—（顶级单位）')}</td>
          <td class="muted mono">${esc(u.code || '-')}</td>
          <td class="right mono">${fmt.n(u.assetCount || 0)}</td>
          <td class="right mono">${fmt.n(sums[u.id] || 0)}</td>
          <td class="right">
            ${upBtn} ${dnBtn}
            <span class="link" data-e="${u.id}">编辑</span>
            <span class="link dg" data-x="${u.id}">删除</span>
          </td>
        </tr>`));
      });
      box.appendChild(tbl);

      /** 同级排序：成功后立即重排表格并刷新左侧单位树 */
      const moveUnit = async (id, dir) => {
        try {
          const r = await API.post('/api/units/sort', { id, dir });
          if (!r.moved) { toast('已经在同级的边界了', 'ok'); return; }
          await load();                       // 内部会 Scope.refresh() + renderUnitTree()
          await Session.loadOptions(true);    // 单位下拉等一并更新
          toast('顺序已更新', 'ok');
        } catch (e) { toast(e.message, 'err'); }
      };
      $$('[data-up]', box).forEach((n) => on(n, 'click', () => moveUnit(n.dataset.up, 'up')));
      $$('[data-dn]', box).forEach((n) => on(n, 'click', () => moveUnit(n.dataset.dn, 'down')));
      $$('[data-e]', box).forEach((n) => on(n, 'click', () => editUnit(list.find((x) => x.id === n.dataset.e), list, load)));
      $$('[data-x]', box).forEach((n) => on(n, 'click', async () => {
        const u = list.find((x) => x.id === n.dataset.x);
        if (!await confirmDlg(`确定删除单位 <b>${esc(u.name)}</b> 吗？`)) return;
        try { await API.del('/api/units/' + u.id); toast('已删除', 'ok'); await Session.loadOptions(true); load(); }
        catch (e) { toast(e.message, 'err'); }
      }));
    }
    load();
  },
};

/** 新增 / 编辑单位（含上级单位层级） */
function editUnit(u, allRows, done) {
  const isNew = !u;
  // 上级候选排除自己及其所有下级，避免把上级设成自己的下级（成环）
  const banned = new Set();
  if (u) {
    banned.add(u.id);
    const collect = (id) => (allRows || []).filter((x) => x.parent === id).forEach((c) => { banned.add(c.id); collect(c.id); });
    collect(u.id);
  }
  const opts = (allRows || []).filter((x) => !banned.has(x.id))
    .sort((a, b) => (a.sort || 0) - (b.sort || 0) || String(a.name).localeCompare(String(b.name), 'zh-CN'))
    .map((x) => `<option value="${esc(x.id)}" ${u && u.parent === x.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('');

  modal({
    title: isNew ? '新增单位' : '编辑单位：' + u.name,
    body: `<div class="field"><label>单位全称</label><input class="inp" id="nu-n" value="${esc(u ? u.name : '')}" placeholder="例如：国家税务总局重庆市江北区税务局">
             <div class="muted" style="font-size:11.5px;margin-top:4px">资产台账的「所属单位」用这个名称，导入数据时按它匹配。</div></div>
           <div class="field"><label>单位简称<b style="color:var(--danger)">*</b></label><input class="inp" id="nu-s" value="${esc(u ? (u.shortName || u.name || '') : '')}" placeholder="例如：江北区税务局">
             <div class="muted" style="font-size:11.5px;margin-top:4px">左侧单位树显示这个名称，必填且不能与其他单位重复。</div></div>
           <div class="field"><label>上级单位（留空则为顶级单位）</label>
             <select class="sel" id="nu-p"><option value="">— 顶级单位 —</option>${opts}</select>
             <div class="muted" style="font-size:11.5px;margin-top:4px">上级单位的用户可查看本单位（下级）数据，但不能修改。</div>
           </div>
           <div class="field"><label>单位代码（可选）</label><input class="inp" id="nu-c" value="${esc(u ? (u.code || '') : '')}"></div>
           <div class="err" style="color:var(--danger);font-size:12px;min-height:16px" id="nu-err"></div>`,
    buttons: [
      { text: '取消' },
      {
        text: '保存', cls: 'pri', onClick: async (close) => {
          try {
            const data = {
              name: $('#nu-n').value.trim(),
              shortName: $('#nu-s').value.trim(),
              code: $('#nu-c').value.trim(),
              parent: $('#nu-p').value,
            };
            if (!data.shortName) { $('#nu-err').textContent = '请填写单位简称'; return; }
            let r;
            if (isNew) r = await API.post('/api/units', data);
            else r = await API.put('/api/units/' + u.id, data);
            const sa = Number((r && r.syncedAssets) || 0);
            const su = Number((r && r.syncedUsers) || 0);
            if (!isNew && r && r.renamed) {
              toast('已保存，并同步更新 ' + sa + ' 条资产的「所属单位」' + (su ? '、' + su + ' 个用户' : ''), 'ok');
            } else {
              toast('已保存', 'ok');
            }
            close(); await Session.loadOptions(true); done && done();
          } catch (e) { $('#nu-err').textContent = e.message; }
        },
      },
    ],
  });
}

/* ------------------------------ 操作日志 ------------------------------ */

Pages.logs = {
  title: '操作日志',
  render(root) {
    if (guard(root, 'user')) return;
    const wrap = h(`<div class="card"><div class="card-h"><h3>操作日志</h3><div class="spacer"></div>
      <input class="inp" id="lg-q" placeholder="搜索操作/对象/用户" style="width:220px"></div>
      <div class="card-b tight"><div class="tbl-wrap" style="max-height:calc(100vh - 190px);overflow:auto"></div></div></div>`);
    root.appendChild(wrap);
    const box = $('.tbl-wrap', wrap);
    let rows = [];

    async function load() {
      box.innerHTML = '<div class="empty">加载中…</div>';
      try {
        const r = await API.get('/api/logs');
        rows = r.rows;
        render();
      } catch (e) { box.innerHTML = `<div class="empty">${esc(e.message)}</div>`; }
    }

    function render() {
      const q = ($('#lg-q').value || '').trim().toLowerCase();
      const list = q ? rows.filter((r) => (r.user + r.action + r.target + r.detail).toLowerCase().includes(q)) : rows;
      clear(box);
      if (!list.length) { box.appendChild(h('<div class="empty">没有匹配的日志</div>')); return; }
      const tbl = h(`<table class="tbl"><thead><tr>
        <th style="width:150px">时间</th><th style="width:110px">操作人</th><th style="width:110px">动作</th>
        <th style="width:220px">对象</th><th>详情</th></tr></thead><tbody></tbody></table>`);
      const tb = $('tbody', tbl);
      list.forEach((r) => {
        const color = /删除|清空/.test(r.action) ? 'r' : /导入|新增/.test(r.action) ? 'b' : /修改|标注/.test(r.action) ? 'c' : 'n';
        tb.appendChild(h(`<tr>
          <td class="muted mono">${esc(r.ts ? r.ts.slice(0, 19).replace('T', ' ') : '')}</td>
          <td>${esc(r.user)}</td>
          <td><span class="tag ${color}">${esc(r.action)}</span></td>
          <td class="ellip" style="max-width:220px">${esc(r.target)}</td>
          <td class="muted">${esc(r.detail)}</td>
        </tr>`));
      });
      box.appendChild(tbl);
    }
    let t;
    on($('#lg-q', wrap), 'input', () => { clearTimeout(t); t = setTimeout(render, 200); });
    load();
  },
};
