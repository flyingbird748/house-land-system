'use strict';
/* ============================================================
 *  import —— Excel 导入向导（上传 → 字段映射 → 预览 → 写入）
 * ============================================================ */

const ImportState = {
  token: '', fileName: '', sheetName: '', headerRowIndex: 0,
  mapping: [], cols: [], preview: [], total: 0, skipped: [], issues: [], issueCount: 0,
  sheets: [],
};

Pages.import = {
    title: 'Excel 导入',
  render(root) {
    if (guard(root, 'import')) return;
    const wrap = h('<div></div>');
    root.appendChild(wrap);

    /* ---- 步骤一：上传 ---- */
    const step1 = h(`
      <div class="card">
        <div class="card-h"><h3>① 选择 Excel 台账文件</h3><div class="spacer"></div>
          <button class="btn sm" id="tpl">下载内置导入模板</button>
        </div>
        <div class="card-b">
          <div class="tpl-box" id="tpl-info">
            <div class="tt">导入模板（内置）</div>
            <div class="ts muted">正在读取模板结构…</div>
          </div>
          <div class="drop" id="drop">
            <div class="ic">⇪</div>
            <div class="t">点击选择，或把 .xlsx / .xls 文件拖到这里</div>
            <div class="s">严格兼容《房屋土地统计表》格式，自动识别表头行与字段，支持合并单元格、日期、公式结果值</div>
          </div>
          <input type="file" id="file" accept=".xlsx,.xlsm,.xls" style="display:none">
          <div class="muted" style="margin-top:12px;font-size:12px;line-height:1.8">
            · 模板第 1-4 行为表头（合并单元格），第 5 行序号、第 6 行填表说明，<b>数据请从第 7 行开始</b>；<br>
            · 表头行可以不在第一行，系统会自动寻找字段最多的一行；<br>
            · <b>同一单位内</b>「资产编号」相同的记录会被识别为同一条资产（用于更新而非重复新增）；不同单位允许相同编号；<br>
            · 首列为「序号 / 行次 / 填表说明 / 合计」等非数据行会自动跳过。
          </div>
        </div>
      </div>`);
    wrap.appendChild(step1);

    // 展示内置模板的结构信息
    API.get('/api/import/template/info').then((info) => {
      const box = $('#tpl-info', step1);
      if (!box || !info) return;
      const items = [
        ['列数', info.cols + ' 列'],
        ['表头', `第 ${info.headerRow}-${info.headerToRow} 行（合并）`],
        ['序号行', `第 ${info.seqRow} 行`],
        ['填表说明行', `第 ${info.noteRow} 行`],
        ['数据起始行', `第 ${info.dataRow} 行`],
        ['字段匹配', `${info.matched} / ${info.cols}`],
      ];
      box.innerHTML = '<div class="tt">导入模板（内置'
        + (info.builtin ? '' : '·兜底生成') + '）</div>'
        + '<div class="ts">' + items.map(([k, v]) => `<span class="ti"><b>${esc(k)}</b>${esc(v)}</span>`).join('') + '</div>'
        + '<div class="ts muted" style="margin-top:6px">'
        + esc(info.sheets && info.sheets.length > 1 ? '工作表：' + info.sheets.join('、') + '（第二个表为逐列填写说明）' : '工作表：' + ((info.sheets || [])[0] || ''))
        + esc(info.size ? ` · ${(info.size / 1024).toFixed(1)} KB` : '')
        + '</div>';
    }).catch(() => {});

    const box2 = h('<div id="imp-2"></div>');
    wrap.appendChild(box2);
    const box3 = h('<div id="imp-3"></div>');
    wrap.appendChild(box3);

    on($('#tpl', step1), 'click', async () => {
      try {
        await downloadAuth('/api/import/template', '房屋土地导入模板.xlsx');
        toast('模板已下载', 'ok');
      } catch (e) { toast(e.message, 'err'); }
    });

    const fileInput = $('#file', step1);
    const drop = $('#drop', step1);
    on(drop, 'click', () => fileInput.click());
    on(fileInput, 'change', () => { if (fileInput.files[0]) upload(fileInput.files[0]); });
    ['dragenter', 'dragover'].forEach((ev) => on(drop, ev, (e) => { e.preventDefault(); drop.classList.add('over'); }));
    ['dragleave', 'drop'].forEach((ev) => on(drop, ev, (e) => { e.preventDefault(); drop.classList.remove('over'); }));
    on(drop, 'drop', (e) => { const f = e.dataTransfer.files[0]; if (f) upload(f); });

    async function upload(file) {
      if (!/\.xlsx$/i.test(file.name) && !/\.xlsm$/i.test(file.name) && !/\.xls$/i.test(file.name)) {
        toast('请上传 .xlsx 或 .xls 格式的 Excel 文件', 'err');
        return;
      }
      drop.innerHTML = '<div class="ic">◌</div><div class="t">正在解析 ' + esc(file.name) + ' …</div>';
      const buf = await file.arrayBuffer();
      let bin = '';
      const bytes = new Uint8Array(buf);
      const CH = 0x8000;
      for (let i = 0; i < bytes.length; i += CH) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
      const b64 = btoa(bin);
      try {
        const r = await API.post('/api/import/preview', { fileName: file.name, content: b64 });
        Object.assign(ImportState, r, { fileName: file.name });
        ImportState.mapping = r.mapping.map((m) => m.key);
        ImportState.cols = r.mapping;
        // 单位可能刚新建，先刷新一次单位列表，否则「默认所属单位」的候选里没有它
        await Session.loadOptions(true).catch(() => {});
        renderStep2();
        renderStep3();
        toast(`解析完成，识别到 ${r.total} 条记录`, 'ok');
      } catch (e) {
        drop.innerHTML = '<div class="ic">⚠</div><div class="t">解析失败</div><div class="s">' + esc(e.message) + '</div>';
      }
    }

    /* ---- 步骤二：字段映射与预览 ---- */
    function renderStep2() {
      clear(box2);
      if (!ImportState.token) return;
      const fields = (Session.options || {}).fields || [];
      const opt = (k) => `<option value="">— 不导入 —</option>` + fields.map((f) =>
        `<option value="${f.key}" ${k === f.key ? 'selected' : ''}>${esc(f.label)}</option>`).join('');

      const card = h(`<div class="card" style="margin-top:12px">
        <div class="card-h"><h3>② 字段匹配与数据预览</h3><div class="spacer"></div>
          <span class="muted" style="font-size:12px">${esc(ImportState.fileName)} ｜ 工作表 <b>${esc(ImportState.sheetName)}</b> ｜ 表头第 ${ImportState.headerRowIndex + 1} 行 ｜ 识别 <b>${ImportState.total}</b> 条</span>
        </div>
        <div class="card-b">
          <div class="tabs">
            <div class="tb on" data-t="map">字段匹配（${ImportState.mapping.filter(Boolean).length} 列）</div>
            <div class="tb" data-t="pv">数据预览</div>
            <div class="tb" data-t="is">异常提示${ImportState.issueCount ? `（${ImportState.issueCount}）` : ''}</div>
            <div class="tb" data-t="sk">跳过行（${ImportState.skipped.length}）</div>
          </div>
          <div id="tp-map"></div>
          <div id="tp-pv" style="display:none"></div>
          <div id="tp-is" style="display:none"></div>
          <div id="tp-sk" style="display:none"></div>
        </div>
      </div>`);
      box2.appendChild(card);

      $$('.tb', card).forEach((t) => on(t, 'click', () => {
        $$('.tb', card).forEach((x) => x.classList.toggle('on', x === t));
        ['map', 'pv', 'is', 'sk'].forEach((k) => { $('#tp-' + k, card).style.display = t.dataset.t === k ? '' : 'none'; });
      }));

      // 字段匹配
      const mt = h(`<table class="map-tbl"><thead><tr><th style="width:52px">列</th><th style="width:230px">Excel 表头</th><th style="width:230px">导入到字段</th><th>示例值</th></tr></thead><tbody></tbody></table>`);
      const mb = $('tbody', mt);
      const sample = ImportState.preview[0] || {};
      ImportState.mapping.forEach((k, i) => {
        const tr = h(`<tr>
          <td class="muted">${String.fromCharCode(65 + (i % 26))}${i >= 26 ? Math.floor(i / 26) : ''}</td>
          <td>${esc(hdrText(i))}${ImportState.cols[i] && ImportState.cols[i].key ? '' : ' <span class="tag n">未匹配</span>'}</td>
          <td><select class="sel" data-i="${i}">${opt(k)}</select></td>
          <td class="muted ellip" style="max-width:280px">${esc(sampleText(i))}</td>
        </tr>`);
        mb.appendChild(tr);
      });
      $('#tp-map', card).appendChild(mt);
      $$('select[data-i]', mt).forEach((s) => on(s, 'change', () => {
        ImportState.mapping[Number(s.dataset.i)] = s.value;
        $$('.tb', card)[0].textContent = `字段匹配（${ImportState.mapping.filter(Boolean).length} 列）`;
      }));

      // 数据预览
      const pv = h('<div style="overflow:auto;max-height:420px"></div>');
      const pt = h('<table class="pv-tbl"><thead></thead><tbody></tbody></table>');
      const keys = ImportState.mapping.filter(Boolean);
      $('thead', pt).appendChild(h('<tr>' + keys.map((k) => `<th>${esc(labelOf(k))}</th>`).join('') + '</tr>'));
      const pbody = $('tbody', pt);
      ImportState.preview.forEach((r) => {
        pbody.appendChild(h('<tr>' + keys.map((k) => `<td>${esc(r[k] == null ? '' : r[k])}</td>`).join('') + '</tr>'));
      });
      pv.appendChild(pt);
      $('#tp-pv', card).appendChild(pv);
      $('#tp-pv', card).appendChild(h(`<div class="muted" style="margin-top:8px;font-size:12px">仅显示前 ${ImportState.preview.length} 行，共 ${ImportState.total} 条将被处理。</div>`));

      // 异常
      const isb = $('#tp-is', card);
      if (!ImportState.issueCount) isb.appendChild(h('<div class="empty">未发现明显问题 ✓</div>'));
      else {
        const t2 = h('<table class="map-tbl"><thead><tr><th style="width:70px">行号</th><th style="width:70px">级别</th><th>说明</th></tr></thead><tbody></tbody></table>');
        const b2 = $('tbody', t2);
        ImportState.issues.slice(0, 200).forEach((x) => {
          b2.appendChild(h(`<tr><td class="muted">${x.row}</td>
            <td><span class="tag ${x.level === 'error' ? 'r' : x.level === 'warn' ? 'o' : 'n'}">${x.level === 'error' ? '错误' : x.level === 'warn' ? '提醒' : '提示'}</span></td>
            <td>${esc(x.msg)}</td></tr>`));
        });
        isb.appendChild(h('<div style="max-height:340px;overflow:auto"></div>')).appendChild(t2);
      }

      // 跳过行
      const skb = $('#tp-sk', card);
      if (!ImportState.skipped.length) skb.appendChild(h('<div class="empty">没有跳过的行</div>'));
      else {
        const t3 = h('<table class="map-tbl"><thead><tr><th style="width:70px">行号</th><th style="width:170px">原因</th><th>首列内容</th></tr></thead><tbody></tbody></table>');
        const b3 = $('tbody', t3);
        ImportState.skipped.forEach((x) => b3.appendChild(h(`<tr><td class="muted">${x.row}</td><td>${esc(x.reason)}</td><td class="muted">${esc(x.sample)}</td></tr>`)));
        skb.appendChild(h('<div style="max-height:340px;overflow:auto"></div>')).appendChild(t3);
      }
    }

    function hdrText(i) {
      const c = ImportState.cols && ImportState.cols[i];
      if (c && c.header) return c.header;
      return '（空表头）';
    }
    function sampleText(i) {
      const k = ImportState.mapping[i];
      const r = ImportState.preview[0];
      if (!k || !r) return '';
      return String(r[k] == null ? '' : r[k]).slice(0, 40);
    }
    function labelOf(k) {
      const f = ((Session.options || {}).fields || []).find((x) => x.key === k);
      return f ? f.label : k;
    }

    /* ---- 步骤三：确认导入 ---- */
    function renderStep3() {
      clear(box3);
      if (!ImportState.token) return;
      // 只能向有写权限的单位导入（下级单位只读）
      const units = ((Session.options || {}).units || []).filter((u) => Session.canWriteUnit(u));
      const defUnit = Session.canWriteUnit(Scope.unit) ? Scope.unit : (Session.myUnit() || '');
      const blocked = Number(ImportState.unitBlocked || 0);
      const overLong = Number(ImportState.overLong || 0);
      const card = h(`<div class="card" style="margin-top:12px">
        <div class="card-h"><h3>③ 确认导入</h3></div>
        <div class="card-b">
          ${overLong ? `<div class="set-note warn" style="margin-bottom:12px">
            <b>有 ${overLong} 行的字段内容超过数据库长度上限</b>（常见于「产权证号」列塞了多个证号，或列对应关系选错）。<br>
            这些行<b>仍会导入</b>，但超长部分会被截断。若「产权证号」这一列看着不对，请在上方「列对应关系」里改选正确的列。
          </div>` : ''}
          ${blocked ? `<div class="set-note warn" style="margin-bottom:12px">
            <b>有 ${blocked} 行的「所属单位」不在你的可写范围内</b>，直接导入会把这些行全部跳过。<br>
            解决办法：在下方「默认所属单位」里填写本次要导入的目标单位（行内单位不可写的记录会<b>自动改导到该单位</b>）；
            若目标单位你也没有写权限，请改用该单位的管理员账号导入，或联系系统管理员。<br>
            当前账号所属单位：<b>${esc(ImportState.myUnit || '（未绑定）')}</b>${ImportState.canAllUnits
    ? '（系统管理员，可向任意单位导入）' : '（仅本单位可写，下级单位为只读）'}。
          </div>` : ''}
          <div class="grid" style="grid-template-columns:1fr 1fr">
            <div class="field" style="margin:0">
              <label>导入模式</label>
              <select class="sel" id="im-mode">
                <option value="upsert">新增并更新（按资产编号去重，推荐）</option>
                <option value="insert">仅新增（本单位内编号已存在的跳过）</option>
                <option value="replace">清空当前数据后全部导入</option>
              </select>
            </div>
            <div class="field" style="margin:0">
              <label>默认所属单位（Excel 中未填写单位时套用）</label>
              <input class="inp" id="im-unit" list="im-units" value="${esc(defUnit)}" placeholder="留空则不设置">
              <datalist id="im-units">${units.map((u) => `<option value="${esc(u)}"></option>`).join('')}</datalist>
            </div>
          </div>
          <div class="muted" style="font-size:12px;margin-top:10px;line-height:1.7">
            去重依据：<b>所属单位 + 资产编号</b>（不同单位允许相同编号）。编号为空的记录始终按新增处理。<br>
            「清空后导入」会删除当前${Session.user && Session.user.unit ? `单位（${esc(Session.user.unit)}）下` : '全部'}的资产数据，请谨慎操作。
          </div>
          <div style="margin-top:14px;display:flex;gap:8px;align-items:center">
            <button class="btn pri lg" id="im-go">开始导入 ${ImportState.total} 条</button>
            <button class="btn" id="im-cancel">取消</button>
            <span id="im-res" style="font-size:12.5px"></span>
          </div>
          <div id="im-prog" style="display:none;margin-top:12px">
            <div class="progress"><div class="p" style="width:0%"></div></div>
            <div class="muted" id="im-prog-txt" style="font-size:11.5px;margin-top:6px">正在准备导入…</div>
          </div>
        </div>
      </div>`);
      box3.appendChild(card);

      on($('#im-cancel', card), 'click', () => {
        ImportState.token = '';
        clear(box2); clear(box3);
        drop.innerHTML = '<div class="ic">⇪</div><div class="t">点击选择，或把 .xlsx / .xls 文件拖到这里</div><div class="s">自动识别表头行与字段，支持合并单元格、日期、公式结果值</div>';
      });

      on($('#im-go', card), 'click', async () => {
        const btn = $('#im-go', card);
        const res = $('#im-res', card);
        const prog = $('#im-prog', card);
        const progBar = $('.p', prog);
        const progTxt = $('#im-prog-txt', card);
        const mode = $('#im-mode', card).value;
        const unit = $('#im-unit', card).value.trim();
        if (mode === 'replace') {
          if (!await confirmDlg('「清空后导入」将删除现有数据后再导入，<b>此操作不可恢复</b>。确定继续吗？')) return;
        }
        btn.disabled = true;
        btn.textContent = '导入中…';
        res.className = 'muted';
        res.textContent = '正在校验并写入数据库…';
        const payload = { token: ImportState.token, mode, unit, mapping: ImportState.mapping };

        // 进度轮询：与备份恢复/离线地图导入同款，提交后按 token 拉取阶段进度
        let timer = null;
        const stopPoll = () => { if (timer) { clearInterval(timer); timer = null; } };
        const startPoll = () => {
          stopPoll();
          prog.style.display = 'block';
          progBar.style.width = '0%';
          progTxt.textContent = '正在准备导入…';
          const tick = async () => {
            try {
              const p = await API.get('/api/import/progress?token=' + encodeURIComponent(ImportState.token));
              if (!p || p.phase === 'idle') return; // 尚未进入写入阶段（如确认闸门）
              const pct = p.total ? Math.min(100, Math.round(p.done / p.total * 100)) : 0;
              progBar.style.width = pct + '%';
              progTxt.textContent = (p.label || '正在导入…') + `（${pct}%）`;
            } catch (e) { /* 轮询失败不影响提交本身 */ }
          };
          timer = setInterval(tick, 250);
        };
        const endPoll = () => { stopPoll(); prog.style.display = 'none'; };

        try {
          let r;
          // 需先探测是否跨单位同编号（该请求不写库、不启动进度），无冲突则直接写入；
          // 为避免进度条在探测阶段空转，探测不轮询，确认写入时才启动。
          const probe = await API.post('/api/import/commit', Object.assign({}, payload, { probe: true }));
          if (probe && probe.needConfirm) {
            const list = probe.conflicts || [];
            const msg = list.map((x) => `已存在的同编号（编号${esc(String(x.no || ''))}）资产属于「${esc(String(x.unit || ''))}」，不影响本次导入，请核实。`).join('<br>')
              + (probe.conflictCount > list.length ? `<br>……另有 ${probe.conflictCount - list.length} 条同类提示` : '')
              + '<br><br>点击［确认］继续导入，点击［取消］放弃导入。';
            const goOn = await confirmDlg(msg, '发现其它单位的同编号资产', '确认');
            if (!goOn) {
              btn.disabled = false;
              btn.textContent = '开始导入 ' + ImportState.total + ' 条';
              res.className = 'muted';
              res.textContent = '已放弃本次导入，未写入任何数据；可修改默认所属单位后重试。';
              return;
            }
          }
          startPoll();
          r = await API.post('/api/import/commit', Object.assign({}, payload, { confirmed: true }));
          endPoll();
          res.className = '';
          const tgt = String(($('#im-unit', card) || {}).value || '').trim();
          const skips = r.skips || [];
          res.innerHTML = `<span style="color:var(--ok)">导入完成：新增 <b>${r.created}</b> 条，更新 <b>${r.updated}</b> 条，跳过 <b>${r.skipped}</b> 条。当前共 ${r.total} 条。</span>`
            + ((r.notes || []).length ? `<br><span class="muted">${esc((r.notes || []).join('；'))}</span>` : '')
            + (skips.length ? `<div style="margin-top:8px"><b>跳过明细</b>（最多列 5 条）：<ul style="margin:4px 0 0 18px;padding:0">${
              skips.slice(0, 5).map((x) => `<li>第 ${x.row} 行${x.name ? `「${esc(x.name)}」` : ''}：${esc(x.reason)}</li>`).join('')
            }</ul>${r.skipped > skips.length ? `<span class="muted">…其余 ${r.skipped - skips.length} 条原因相同</span>` : ''}</div>` : '')
            + ((r.truncs || []).length ? `<div style="margin-top:8px"><b>超长明细</b>（已截断保存，最多列 5 条）：<ul style="margin:4px 0 0 18px;padding:0">${
              (r.truncs || []).slice(0, 5).map((x) => `<li>第 ${x.row} 行${x.name ? `「${esc(x.name)}」` : ''}：${esc((x.fields || []).join('、'))}</li>`).join('')
            }</ul>${r.truncated > (r.truncs || []).length ? `<span class="muted">…其余 ${r.truncated - (r.truncs || []).length} 条同类问题</span>` : ''}</div>` : '');
          toast('导入完成', 'ok');
          btn.textContent = '已完成';
          await Session.loadOptions(true);
          $('#im-cancel', card).textContent = '导入其它文件';
        } catch (e) {
          endPoll();
          res.innerHTML = `<span style="color:var(--danger)">${esc(e.message)}</span>`;
          btn.disabled = false;
          btn.textContent = '重试导入';
        }
      });
    }
  },
};
