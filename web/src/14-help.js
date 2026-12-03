'use strict';
/* ============================================================
 *  help —— 帮助与感谢
 *
 *  版式参照「分析报告」：.rp-wrap + .rp-bar 工具条 + .card.rp-doc 正文（仿公文排版）。
 *
 *  ★ 文字可编辑（2026-11-09）：正文里的每一段文字都抽成 HELP_DEFAULTS 的键值，
 *    系统管理员在工具条点「✎ 编辑文字」即可在原位置就地修改，保存到 settings 表
 *    （键 helpContent，接口 GET/PUT /api/settings/help）；其他角色只读。
 *    未保存过（或旧后端没有该接口）时显示内置默认文字，功能不受影响。
 *
 *  ★ 安全：所有文字都经 esc() 后再做极简行内标记替换，用户无法注入 HTML。
 *    支持的标记：**加粗**、*斜体*、`代码`；列表类字段用换行分隔每项。
 *
 *  ★ 改内置文案时改 HELP_DEFAULTS 即可（模板结构在 helpDoc() 里，不要下放给编辑者）。
 * ============================================================ */

/** 内置默认文字（key 一经发布不要随意改名，否则已保存的自定义文字会失效） */
const HELP_DEFAULTS = {
  chipSteps: '6 步',
  chipBackup: '系统内置 / 命令行',
  chipSource: 'README.md',
  docTitle: '帮助与感谢',
  intro: '系统初始是**空库**（无单位、无资产、无用户、无地图密钥）。以下内容摘自项目 `README.md`，按顺序操作即可完成初始化与数据保全。',
  s1Title: '一、首次使用步骤（建议按顺序）',
  s1i1: '**建单位** —— 「系统设置 → 单位管理」新增本单位（可建多级：上级单位选父级）。单位是数据权限的基础：用户只能看自己绑定的单位及其下级。',
  s1i2: '**建用户** —— 「系统设置 → 用户管理」按需新增账号：',
  s1i2sub: '**单位管理员**：本单位可增删改，下级只读；\n**录入员**：本单位可录入编辑；\n**浏览员**：只读。',
  s1i2tail: '非系统管理员的账号**必须绑定单位**。',
  s1i3: '**配地图（可选）** —— 「系统设置 → 地图服务」选择服务商并填入 Key：腾讯地图 / 天地图，页面上有注册申请 Key 的详细步骤与测试按钮。*不配置也能用系统*，只是地图标注、房产预览的地图底图不可用。',
  s1i4: '**录入资产** —— 两种方式：',
  s1i4sub: '手工：「资产台账 → 新增资产」逐条填写；\n批量：「Excel 导入」下载标准模板 → 填好后上传（支持合并单元格、日期、公式结果值）。',
  s1i5: '**地图打点（可选）** —— 「地图标注」页选资产 → 在地图上点选位置 → 「确认标注位置」（也可先用「地址批量解析」或右上角位置搜索定位）。',
  s1i6: '**看图与报告** —— 「数据看板」看统计图表；「分析报告」按当前数据自动生成报告，报告中的编制人数、科室数等外部口径由**各单位**在「系统设置 → 报告参数」中维护；系统管理员看到的是各单位数值相加后的汇总，并可在汇总表里**直接代各单位录入 / 修改**，单位管理员可维护本单位参数。',
  s2Title: '二、备份与恢复',
  s2Lead: '不用碰数据库，登录后在「**系统设置 → 数据备份与恢复**」里点鼠标即可完成（推荐）：',
  s2i1: '**备份范围**：系统管理员可备份**整库**或**任一单位**；单位管理员只能备份**本单位及全部下级单位**。选中上级单位时自动带上它的所有下级。',
  s2i2: '**备份内容**：资产台账（含地图标注的坐标与轮廓）、房产图片（元信息 **+ 图片文件**）、**单位信息**、**用户信息与密码**（恢复后可用备份时的原密码登录）、分析报告参数，外加地图服务配置（仅系统管理员）。下载的是**单个 `.zip` 备份包**。',
  s2i3: '**恢复方式**：',
  s2i3sub: '**合并**（默认）：按编号覆盖写入，范围内现有而备份里没有的数据**保留**；\n**覆盖**：先清空范围内现有的资产 / 图片 / 用户 / 报告参数再写入（**单位只更新不删除**）。',
  s2i4: '**权限边界**：非系统管理员只能恢复本单位及下级单位的数据；备份文件里含越权数据时会被**整包拒绝**（不会写一半）。',
  s2i5: '**旧版备份**：旧版 `.json` 备份仍可恢复，但其中不含图片文件，恢复时不会改动本机现有图片。',
  cliTitle: '进阶：命令行备份（数据库 + 图片目录）',
  cli: '用 `mariadb-dump -uroot -p house_land > backup-日期.sql` 导出数据库，恢复用 `mariadb -uroot -p house_land < backup-日期.sql`；上传的图片在 `data/images/<资产ID>/`，整机迁移时一并复制即可。',
  s3Title: '三、特别感谢',
  thanks: '特别感谢：各级领导提出设计目标和思路，合川区税务局提供程序设计经验借鉴，两江新区税务局杨玉慧提供数据模板设计，张超、谭玉华、刘侃、蒋歆（排名不分先后）帮助进行数据校验。资产工作前路漫漫，诸君并肩前行！程序开发：一壶梅子酒',
};

const HelpState = {
  content: Object.assign({}, HELP_DEFAULTS),
  canEdit: false,
  edit: false,
  wrap: null,
};

/** 先转义再做白名单标记，杜绝 HTML 注入 */
function helpInline(s) {
  let out = esc(s == null ? '' : s);
  const codes = [];
  out = out.replace(/`([^`]+)`/g, (_, x) => { codes.push(x); return '\u0001' + (codes.length - 1) + '\u0002'; });
  out = out.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  out = out.replace(/\*([^*]+)\*/g, '<i>$1</i>');
  out = out.replace(/\u0001(\d+)\u0002/g, (_, i) => '<code>' + codes[Number(i)] + '</code>');
  return out;
}

function helpRaw(key) {
  const v = HelpState.content[key];
  return typeof v === 'string' ? v : (HELP_DEFAULTS[key] || '');
}

/** 一段文字：只读是 span，编辑模式换成 textarea */
function helpT(key, edit, cls) {
  const raw = helpRaw(key);
  if (edit) {
    const rows = Math.min(6, Math.max(2, raw.split('\n').length));
    return `<textarea class="hp-inp ${cls || ''}" data-k="${esc(key)}" rows="${rows}">${esc(raw)}</textarea>`;
  }
  return `<span class="hp-t" data-k="${esc(key)}">${helpInline(raw)}</span>`;
}

/** 列表字段：每换行一项；编辑模式给一个多行 textarea */
function helpSub(key, edit) {
  const raw = helpRaw(key);
  if (edit) return `<li>${helpT(key, true, 'hp-inp-list')}</li>`;
  return raw.split('\n').map((x) => x.trim()).filter(Boolean)
    .map((x) => `<li>${helpInline(x)}</li>`).join('');
}

/** 工具条胶囊里的短文字 */
function helpChip(key, edit) {
  const raw = helpRaw(key);
  if (edit) return `<input class="hp-chip-inp" data-k="${esc(key)}" value="${esc(raw)}">`;
  return `<b>${helpInline(raw)}</b>`;
}

function helpBar(edit) {
  const C = (k) => helpChip(k, edit);
  const printBtn = '<button class="btn sm" id="hp-print">⎙ 打印 / 存为 PDF</button>';
  let right;
  if (!HelpState.canEdit) {
    right = printBtn;
  } else if (!edit) {
    right = `<button class="btn sm pri" id="hp-edit">✎ 编辑文字</button>${printBtn}`;
  } else {
    right = `<span class="hp-hint">编辑模式：<code>**加粗**</code> <code>*斜体*</code> <code>\`代码\`</code>，列表每行一项</span>
      <button class="btn sm pri" id="hp-save">保存</button>
      <button class="btn sm" id="hp-cancel">取消</button>
      <button class="btn sm" id="hp-reset">恢复默认</button>`;
  }
  return `<div class="card hp-toolbar"><div class="card-b">
    <div class="hp-toolbar-row">
      <div class="rp-meta">
        <span class="rp-chip">首次使用：${C('chipSteps')}</span>
        <span class="rp-chip">备份与恢复：${C('chipBackup')}</span>
        <span class="rp-chip">内容来源：${C('chipSource')}</span>
      </div>
      <div class="spacer"></div>
      ${right}
    </div>
  </div></div>`;
}

function helpDoc(edit) {
  const T = (k) => helpT(k, edit);
  const SUB = (k) => helpSub(k, edit);
  return `<div class="card rp-doc"><div class="card-b hp-body">
    <h1>${T('docTitle')}</h1>
    <p>${T('intro')}</p>

    <h3>${T('s1Title')}</h3>
    <ol style="font-size:14px;line-height:1.95;padding-left:24px;margin:0 0 16px">
      <li style="margin-bottom:9px">${T('s1i1')}</li>
      <li style="margin-bottom:9px">${T('s1i2')}
        <ul style="margin:6px 0 0;padding-left:22px;line-height:1.9">${SUB('s1i2sub')}</ul>
        ${T('s1i2tail')}</li>
      <li style="margin-bottom:9px">${T('s1i3')}</li>
      <li style="margin-bottom:9px">${T('s1i4')}
        <ul style="margin:6px 0 0;padding-left:22px;line-height:1.9">${SUB('s1i4sub')}</ul></li>
      <li style="margin-bottom:9px">${T('s1i5')}</li>
      <li style="margin-bottom:2px">${T('s1i6')}</li>
    </ol>

    <h3>${T('s2Title')}</h3>
    <p>${T('s2Lead')}</p>
    <ul style="font-size:14px;line-height:1.95;padding-left:24px;margin:0 0 14px">
      <li style="margin-bottom:8px">${T('s2i1')}</li>
      <li style="margin-bottom:8px">${T('s2i2')}</li>
      <li style="margin-bottom:8px">${T('s2i3')}
        <ul style="margin:6px 0 0;padding-left:22px;line-height:1.9">${SUB('s2i3sub')}</ul></li>
      <li style="margin-bottom:8px">${T('s2i4')}</li>
      <li style="margin-bottom:2px">${T('s2i5')}</li>
    </ul>
    <h4>${T('cliTitle')}</h4>
    <p>${T('cli')}</p>

    <h3>${T('s3Title')}</h3>
    <blockquote style="border-left-color:var(--brand,#2b5cd9);background:var(--bg-soft,#f5f7fb);
      padding:16px 20px;border-radius:0 8px 8px 0;margin:14px 0 4px">
      <p style="font-size:14px;line-height:2.1;margin:0;text-align:justify;color:var(--text,#1f2430)">${T('thanks')}</p>
    </blockquote>
  </div></div>`;
}

function helpPaint() {
  if (!HelpState.wrap) return;
  clear(HelpState.wrap);
  const edit = HelpState.edit;
  const bar = h(helpBar(edit));
  HelpState.wrap.appendChild(bar);
  HelpState.wrap.appendChild(h(helpDoc(edit)));
  on($('#hp-print', bar), 'click', () => window.print());
  on($('#hp-edit', bar), 'click', () => { HelpState.edit = true; helpPaint(); });
  on($('#hp-cancel', bar), 'click', () => { HelpState.edit = false; helpPaint(); });
  on($('#hp-save', bar), 'click', helpSave);
  on($('#hp-reset', bar), 'click', helpReset);
  if (edit) $$('.hp-inp', HelpState.wrap).forEach((el) => {
    // 让文本框高度贴合内容，长段落不必在小框里滚动
    el.style.height = 'auto';
    el.style.height = Math.min(320, Math.max(38, el.scrollHeight + 4)) + 'px';
  });
}

async function helpSave() {
  const content = {};
  $$('[data-k]', HelpState.wrap).forEach((el) => {
    if (el.value !== undefined) content[el.dataset.k] = String(el.value == null ? '' : el.value);
  });
  const btn = $('#hp-save');
  if (btn) { btn.disabled = true; btn.textContent = '保存中…'; }
  try {
    const r = await API.put('/api/settings/help', { content });
    HelpState.content = Object.assign({}, HELP_DEFAULTS, (r && r.content) || content);
    HelpState.edit = false;
    helpPaint();
    toast('已保存，其他用户刷新页面后即可看到新内容', 'ok');
  } catch (e) {
    toast('保存失败：' + (e && e.message ? e.message : e), 'err', 4000);
    if (btn) { btn.disabled = false; btn.textContent = '保存'; }
  }
}

async function helpReset() {
  const yes = await confirmDlg(
    '确定恢复为系统内置的默认文字吗？已保存的自定义内容将被清除，且不可撤销。',
    '恢复默认内容', '恢复默认');
  if (!yes) return;
  try {
    await API.put('/api/settings/help', { reset: true });
    HelpState.content = Object.assign({}, HELP_DEFAULTS);
    HelpState.edit = false;
    helpPaint();
    toast('已恢复默认内容', 'ok');
  } catch (e) {
    toast('恢复失败：' + (e && e.message ? e.message : e), 'err', 4000);
  }
}

Pages.help = {
  title: '帮助与感谢',

  render(root) {
    clear(root);
    HelpState.edit = false;
    HelpState.wrap = h('<div class="rp-wrap hp-wrap"></div>');
    root.appendChild(HelpState.wrap);
    helpPaint(); // 先渲染内置文字，接口慢/旧后端 404 时页面也不会空白

    API.get('/api/settings/help').then((r) => {
      HelpState.content = Object.assign({}, HELP_DEFAULTS, (r && r.content) || {});
      // 双重判定：后端 canEdit 仅系统管理员为 true，前端会话再兜一层
      HelpState.canEdit = !!(r && r.canEdit) && typeof Session !== 'undefined' && !!Session.isSysAdmin();
      helpPaint();
    }).catch(() => {
      // 旧后端没有该接口（404）或网络异常：保持内置文字与只读，不显示编辑入口
      HelpState.canEdit = false;
    });
  },
};
