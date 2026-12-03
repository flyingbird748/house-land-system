'use strict';
/* ============================================================
 *  approval —— 资产变更审批（提交要件 / 台账标记 / 看板数据变化）
 *  受控字段与后端 server/lib/approval.js 保持一致
 * ============================================================ */

const Approval = (function () {
  const PROTECTED = [
    { key: 'useStatus', label: '当前使用状态' },
    { key: 'category', label: '资产分类' },
    { key: 'purpose', label: '资产用途' },
    { key: 'hasTitle', label: '是否有产权' },
  ];
  const DOC_KINDS = ['党委会议纪要', '请示', '批复', '协议', '产权证书', '其他材料'];
  const MAX_FILES = 10;
  const MAX_FILE_BYTES = 5 * 1024 * 1024;

  function norm(v) { return v === null || v === undefined ? '' : String(v); }

  /** 表单值与库中资产比较，只返回四项受控字段的差异 */
  function diff(asset, data) {
    const out = [];
    for (const f of PROTECTED) {
      if (!data || !Object.prototype.hasOwnProperty.call(data, f.key)) continue;
      const from = asset ? asset[f.key] : null;
      const to = data[f.key] === null || data[f.key] === undefined ? '' : String(data[f.key]);
      if (norm(from) !== to) out.push({ key: f.key, label: f.label, from: norm(from), to });
    }
    return out;
  }

  function readBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('读取文件失败：' + file.name));
      reader.readAsDataURL(file);
    });
  }

  function statusTag(r) {
    const cls = r.status === 'approved' ? 'ok' : (r.status === 'rejected' ? 'no' : 'wait');
    return `<span class="ap-st ${cls}">${esc(r.statusLabel || r.status)}</span>`;
  }

  function changeHtml(r) {
    if (r.action === 'delete') return '<span style="color:var(--danger);font-weight:600">申请删除该资产</span>';
    return (r.changes || []).map((c) => `${esc(c.label)}：${esc(c.from || '空')} → <b>${esc(c.to || '空')}</b>`).join('<br>');
  }

  /**
   * 提交要件弹窗。
   * cfg: {title, intro, summary, assetIds, action, changes, note, done}
   * 提交成功后逐条创建申请单（批量删除时每个资产一张），再回调 done()。
   */
  function openSubmit(cfg) {
    const root = h('<div class="ap-submit"></div>');
    root.appendChild(h(`<div class="ap-summary">${cfg.summary || ''}</div>`));
    // h() 只返回片段的第一个根节点，多节点必须包一层容器，否则后面的输入框会被丢掉
    root.appendChild(h(`<div><div class="sec-title" style="margin-top:14px">上传要件材料</div>
      <div class="ap-hint">按管理要求上传党委会议纪要、请示、批复、协议、产权证书等相关材料。
      至少 1 份，最多 ${MAX_FILES} 份；单份不超过 5MB，支持 PDF / 图片 / Word / Excel。</div></div>`));
    const docBox = h('<div class="ap-docs"></div>');
    DOC_KINDS.forEach((kind) => {
      const row = h(`<label class="ap-doc"><span class="ap-doc-k">${esc(kind)}</span>
        <input type="file" data-kind="${esc(kind)}" ${kind === '其他材料' ? 'multiple' : ''}
        accept=".pdf,.doc,.docx,.xls,.xlsx,.jpg,.jpeg,.png,.gif,.webp"></label>`);
      docBox.appendChild(row);
    });
    root.appendChild(docBox);
    root.appendChild(h(`<div><div class="sec-title" style="margin-top:14px">变更说明（选填）</div>
      <textarea class="ta ap-note" maxlength="1000" placeholder="补充说明变更原因、依据等，便于上级单位审批"></textarea></div>`));
    const err = h('<div class="ap-err" style="color:var(--danger);font-size:12px;min-height:18px;margin-top:8px"></div>');
    root.appendChild(err);

    const dlg = modal({ title: cfg.title || '提交审批申请', size: 'wide', bodyNode: root, buttons: [] });
    const cancel = h('<button class="btn">取消</button>');
    const send = h('<button class="btn pri">提交审批申请</button>');
    on(cancel, 'click', () => dlg.close());
    on(send, 'click', async () => {
      err.textContent = '';
      send.disabled = true;
      try {
        const files = [];
        $$('input[type=file]', docBox).forEach((input) => {
          [...(input.files || [])].forEach((f) => files.push({ input, file: f }));
        });
        if (!files.length) throw new Error('请至少上传一份要件材料');
        if (files.length > MAX_FILES) throw new Error(`最多上传 ${MAX_FILES} 份要件材料`);
        const payload = [];
        let total = 0;
        for (const { input, file } of files) {
          if (file.size > MAX_FILE_BYTES) throw new Error(`「${file.name}」超过 5MB，请压缩后再上传`);
          total += file.size;
          if (total > 20 * 1024 * 1024) throw new Error('要件材料总大小超过 20MB，请精简后再上传');
          payload.push({ kind: input.dataset.kind || '其他材料', name: file.name, data: await readBase64(file) });
        }
        const body = {
          action: cfg.action, changes: cfg.changes || [], files: payload,
          note: ($('.ap-note', root) || {}).value || '',
        };
        let okCount = 0;
        const failures = [];
        for (const id of cfg.assetIds) {
          try {
            await API.post('/api/change-requests', Object.assign({}, body, { assetId: id }));
            okCount++;
          } catch (e) { failures.push(e.message); }
        }
        dlg.close();
        if (okCount) {
          toast(`已提交 ${okCount} 条审批申请，等待上级单位审批`, 'ok', 3200);
          if (typeof cfg.done === 'function') cfg.done();
        }
        if (failures.length) toast(`有 ${failures.length} 条未提交：${failures[0]}`, 'err', 4200);
      } catch (e) {
        err.textContent = e.message;
        send.disabled = false;
      }
    });
    dlg.foot.appendChild(cancel);
    dlg.foot.appendChild(send);
    return dlg;
  }

  /** 编辑保存前拦截：四项关键字段变化 → 返回 true（已转审批）；无变化 → false（走正常保存） */
  function submitUpdate(asset, data, done) {
    const changes = diff(asset, data);
    if (!changes.length) return false;
    const summary = `<div class="ap-sum-t">资产：${esc(asset.name || asset.assetNo || asset.id)}</div>
      <div class="muted" style="font-size:12px;margin-top:4px">${esc(asset.unit || '')}　修改以下关键字段需上级单位审批，审批通过前原数据保持不变。</div>
      <table class="ap-diff"><tbody>${changes.map((c) => `<tr><td>${esc(c.label)}</td>
        <td class="muted">${esc(c.from || '空')}</td><td class="arw">→</td><td><b>${esc(c.to || '空')}</b></td></tr>`).join('')}</tbody></table>`;
    openSubmit({
      title: '提交变更审批申请',
      summary, assetIds: [asset.id], action: 'update', changes, done,
    });
    return true;
  }

  /** 单条删除：先由台账确认，再进入要件上传 */
  function submitDelete(asset, done) {
    const summary = `<div class="ap-sum-t" style="color:var(--danger)">申请删除资产：${esc(asset.name || asset.assetNo || asset.id)}</div>
      <div class="muted" style="font-size:12px;margin-top:4px">${esc(asset.unit || '')}　审批通过前该资产仍保留在台账中，并紫色高亮置顶。</div>`;
    openSubmit({ title: '提交删除审批申请', summary, assetIds: [asset.id], action: 'delete', changes: [], done });
  }

  /** 批量删除：每个资产生成一张申请单，要件共用 */
  function submitBatchDelete(assets, done) {
    const list = assets || [];
    if (!list.length) { toast('没有可提交的资产', 'err'); return; }
    const summary = `<div class="ap-sum-t" style="color:var(--danger)">申请删除 ${list.length} 条资产</div>
      <div class="muted" style="font-size:12px;margin-top:4px">${list.slice(0, 8).map((a) => esc(a.name || a.assetNo || a.id)).join('、')}${list.length > 8 ? ' 等' : ''}　审批通过前均保留在台账中。</div>`;
    openSubmit({
      title: '批量提交删除审批申请', summary,
      assetIds: list.map((a) => a.id), action: 'delete', changes: [], done,
    });
  }

  /** 看板卡片：与「分类汇总」同一套 card / tbl 风格 */
  function dashboardCard(scopeParams, onChanged) {
    const sp = scopeParams || {};
    const card = h(`<div class="card ap-card"><div class="card-h"><h3>数据变化</h3>
      <div class="spacer"></div><div class="acts"></div></div>
      <div class="card-b tight"><div class="tbl-wrap"></div></div></div>`);
    load();

    async function load() {
      const box = $('.tbl-wrap', card);
      box.innerHTML = '<div class="empty">正在加载数据变化…</div>';
      let r;
      try {
        r = await API.getQ('/api/change-requests', { unit: sp.unit || '' });
      } catch (e) {
        box.innerHTML = `<div class="empty"><div class="ic">⚠</div><div>${esc(e.message)}</div></div>`;
        return;
      }
      const c = r.counts || {};
      $('.acts', card).innerHTML = `<span class="ap-count">待审批 <b>${c.pending || 0}</b> · 通过 ${c.approved || 0} · 拒绝 ${c.rejected || 0}</span>`;
      const tbl = h(`<table class="tbl"><thead><tr>
        <th style="width:118px">单位</th><th>资产信息</th><th style="width:250px">变化内容</th>
        <th style="width:132px">申请人 / 时间</th><th style="width:96px">状态</th>
        <th style="width:70px">资料</th><th style="width:66px">操作</th>
      </tr></thead><tbody></tbody></table>`);
      const tb = $('tbody', tbl);
      (r.rows || []).forEach((row) => {
        const tr = h(`<tr class="ap-row ${row.status === 'pending' ? 'ap-pending' : ''}" data-req="${esc(row.id)}">
          <td><div class="ellip" style="max-width:112px">${esc(row.unit || '-')}</div></td>
          <td><div class="ellip" style="max-width:300px">${esc(row.assetName || '未命名')}</div>
              <div class="muted" style="font-size:11.5px">${esc(row.assetNo ? '编号 ' + row.assetNo : row.assetId)}</div></td>
          <td style="font-size:12px;line-height:1.6">${changeHtml(row)}</td>
          <td class="muted" style="font-size:11.5px">${esc(row.applicant || '-')}
              <div>${esc(String(row.createdAt || '').slice(0, 16).replace('T', ' '))}</div></td>
          <td>${statusTag(row)}${row.status === 'rejected' && row.reason
            ? `<div class="ap-reason" title="${esc(row.reason)}">理由：${esc(fmt.cut(row.reason, 12))}</div>` : ''}
              ${row.status === 'approved' && row.approver ? `<div class="muted" style="font-size:11px">${esc(row.approver)}</div>` : ''}</td>
          <td class="mono">${(row.files || []).length} 份</td>
          <td><span class="link">${row.canApprove && row.status === 'pending' ? '审批' : '查看'}</span></td>
        </tr>`);
        tb.appendChild(tr);
      });
      if (!(r.rows || []).length) tb.appendChild(h('<tr><td colspan="7" class="muted">暂无数据变化记录</td></tr>'));
      on(tbl, 'click', (e) => {
        const row = e.target.closest ? e.target.closest('.ap-row') : null;
        if (!row) return;
        const item = (r.rows || []).find((x) => x.id === row.getAttribute('data-req'));
        if (item) detail(item, () => { load(); if (typeof onChanged === 'function') onChanged(); });
      });
      box.innerHTML = '';
      box.appendChild(tbl);
    }

    return card;
  }

  /** 详情 + 审批弹窗 */
  function detail(r, refresh) {
    const root = h('<div class="ap-detail"></div>');
    root.appendChild(h(`<div class="ap-meta">
      <div><span class="muted">资产：</span><b>${esc(r.assetName || '未命名')}</b>　<span class="muted">${esc(r.unit || '')}</span></div>
      <div style="margin-top:5px"><span class="muted">类型：</span>${r.action === 'delete' ? '删除资产' : '修改关键字段'}　
        <span class="muted">申请人：</span>${esc(r.applicant || '-')}　
        <span class="muted">提交时间：</span>${esc(String(r.createdAt || '').slice(0, 19).replace('T', ' '))}　${statusTag(r)}</div>
      ${r.note ? `<div style="margin-top:5px"><span class="muted">变更说明：</span>${esc(r.note)}</div>` : ''}
    </div>`));

    root.appendChild(h('<div class="sec-title" style="margin-top:14px">变化内容</div>'));
    if (r.action === 'delete') {
      root.appendChild(h('<div class="ap-summary" style="color:var(--danger)">申请删除整条资产记录（审批通过后才真正删除）</div>'));
    } else {
      const t = h(`<table class="ap-diff"><thead><tr><th>字段</th><th>修改前</th><th></th><th>修改后</th></tr></thead><tbody></tbody></table>`);
      const tb = $('tbody', t);
      (r.changes || []).forEach((c) => {
        tb.appendChild(h(`<tr><td>${esc(c.label)}</td><td class="muted">${esc(c.from || '空')}</td>
          <td class="arw">→</td><td><b>${esc(c.to || '空')}</b></td></tr>`));
      });
      root.appendChild(t);
    }

    root.appendChild(h('<div class="sec-title" style="margin-top:14px">上传的要件材料</div>'));
    const fbox = h('<div class="ap-files"></div>');
    (r.files || []).forEach((f) => {
      const link = h(`<a class="ap-file" href="javascript:void(0)" title="点击下载 ${esc(f.name)}">
        <span class="ap-fk">${esc(f.kind)}</span><span class="ap-fn">${esc(f.name)}</span>
        <span class="muted">${f.size ? (f.size / 1024).toFixed(1) + 'KB' : '-'}</span></a>`);
      on(link, 'click', () => {
        downloadAuth('/api/change-requests/' + encodeURIComponent(r.id) + '/file/' + encodeURIComponent(f.id), f.name)
          .catch((e) => toast(e.message, 'err'));
      });
      fbox.appendChild(link);
    });
    if (!(r.files || []).length) fbox.appendChild(h('<div class="muted">未上传附件</div>'));
    root.appendChild(fbox);

    if (r.status === 'rejected') {
      root.appendChild(h(`<div class="ap-reason-box"><b>拒绝理由</b><div>${esc(r.reason || '未填写')}</div>
        <div class="muted" style="font-size:11.5px;margin-top:4px">${esc(r.approver || '')}　${esc(String(r.decidedAt || '').slice(0, 16).replace('T', ' '))}</div></div>`));
    }
    if (r.status === 'approved') {
      root.appendChild(h(`<div class="ap-ok-box">审批通过${r.approver ? '　审批人：' + esc(r.approver) : ''}</div>`));
    }

    const dlg = modal({ title: '数据变化详情', size: 'wide', bodyNode: root, buttons: [] });
    if (r.canApprove && r.status === 'pending') {
      root.appendChild(h(`<div><div class="sec-title" style="margin-top:14px">审批意见</div>
        <textarea class="ta ap-reason-input" maxlength="500" placeholder="拒绝时必须填写理由，下级单位可在数据看板查看"></textarea></div>`));
      const yes = h('<button class="btn pri">同意</button>');
      const no = h('<button class="btn danger">拒绝</button>');
      const decide = async (action) => {
        const text = ($('.ap-reason-input', root) || {}).value || '';
        if (action === 'reject' && !String(text).trim()) { toast('拒绝时必须填写理由', 'err'); return; }
        yes.disabled = true; no.disabled = true;
        try {
          await API.post('/api/change-requests/' + encodeURIComponent(r.id) + '/' + action, { reason: text });
          dlg.close();
          toast(action === 'approve' ? '已同意，变更已生效' : '已拒绝，理由已通知下级单位', 'ok');
          if (typeof refresh === 'function') refresh();
        } catch (e) {
          toast(e.message, 'err');
          yes.disabled = false; no.disabled = false;
        }
      };
      on(yes, 'click', () => decide('approve'));
      on(no, 'click', () => decide('reject'));
      dlg.foot.appendChild(yes);
      dlg.foot.appendChild(no);
    }
    const close = h('<button class="btn">关闭</button>');
    on(close, 'click', () => dlg.close());
    dlg.foot.appendChild(close);
  }

  return {
    PROTECTED, DOC_KINDS, diff, openSubmit,
    submitUpdate, submitDelete, submitBatchDelete,
    dashboardCard, detail, statusTag,
  };
})();
