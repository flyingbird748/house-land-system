'use strict';
/**
 * 数据质量检测 —— 按《判断规则.docx》的 12 条规则 + 期限过期规则 + 产权面积非空规则核查资产台账。
 *
 * 每条规则返回 { code, title, fields, hint }：
 *   code   规则编号（rule1..rule14）
 *   title  规则名（文档原文）
 *   fields 相关字段 key（供前端定位/高亮）
 *   hint   本条资产命中的具体原因（可直接展示给填报人）
 *
 * 只做检测、不改数据。范围由调用方用 repo.assets.listAll(q, org.unitScope(me)) 限定。
 * 判定口径与 schema.js / report.js 保持一致：
 *   有效值 = 非 null / undefined / 空串 / 纯空白；数值 0 也算已填（金额 0 单独按规则处理）。
 *   hasTitle 有产权 = 有产权 / 是 / 有。
 *   是否类字段用 yes(v) = 是 / 有 / 1 / true。
 */
const time = require('./time.js');

const VALID_STATUS = ['自用', '闲置', '出租', '出借', '租入', '借入', '其他'];

const blank = (v) => v === null || v === undefined || (typeof v === 'string' && !v.trim());
const yes = (v) => {
  if (v === true || v === 1 || v === '1') return true;
  const s = String(v == null ? '' : v).trim();
  return s === '是' || s === '有' || s === 'Y' || s === 'y';
};
const no = (v) => {
  const s = String(v == null ? '' : v).trim();
  return s === '否' || s === '无' || s === 'N' || s === 'n';
};
/** 是否出租出借：是 / 出租 / 出借 均视为是 */
const rentedYes = (v) => yes(v) || String(v == null ? '' : v).trim() === '出租' || String(v == null ? '' : v).trim() === '出借';
/** 是否租入借入：是 / 租入 / 借入 均视为是 */
const leasedYes = (v) => yes(v) || String(v == null ? '' : v).trim() === '租入' || String(v == null ? '' : v).trim() === '借入';
/** 有产权 */
const titled = (v) => v === '有产权' || v === '是' || v === '有';
/** 数值（0 视为有效填写） */
const num = (v) => {
  if (blank(v)) return null;
  const n = Number(String(v).replace(/[,，\s元]/g, ''));
  return Number.isFinite(n) ? n : null;
};
/** 日期：仅接受可解析的 yyyy-mm-dd 等格式 */
const dateVal = (v) => (blank(v) ? null : (time.ageFromDate(v) === null && !/^\d{4}[-\/.年]\d{1,2}[-\/.月]\d{1,2}/.test(String(v).trim()) ? null : String(v).trim()));

/**
 * 从自由文本的「截止期限」中解析出最晚的一个日期，返回 YYYYMMDD 数字。
 * 台账实际格式多样：2029.12.19 / 2030-10-31 / 2024/9/1 / 2023年5月31日 /
 * 2027年6年30日（错字）/ 2023年5月31日-2028年6月1日（区间取结束日）/
 * 20250101-20251231（8位紧凑）/ 47299（Excel 序列号）。
 * 含「长期」视为不限期直接豁免；无日期（否/无/空）返回 null，由其他规则处理。
 */
function termDeadline(v) {
  if (blank(v)) return null;
  const s = String(v).trim();
  if (s.indexOf('长期') >= 0) return null;
  const found = [];
  const push = (y, mo, d) => {
    y = Number(y); mo = Number(mo); d = Number(d);
    if (y < 1990 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31) return;
    const dt = new Date(y, mo - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return; // 排除 2 月 30 日等无效日期
    found.push(y * 10000 + mo * 100 + d);
  };
  let m;
  // 中文日期（含「2027年6年30日」这类把月错写成年的情况）
  const reCn = /(\d{4})\s*年\s*(\d{1,2})\s*[月年]\s*(\d{1,2})\s*日?/g;
  while ((m = reCn.exec(s))) push(m[1], m[2], m[3]);
  // 数字分隔日期：2029.12.19 / 2030-10-31 / 2024/9/1 / 2026.11-14
  const reSep = /(\d{4})\s*[.\-/]\s*(\d{1,2})\s*[.\-/]\s*(\d{1,2})(?!\d)/g;
  while ((m = reSep.exec(s))) push(m[1], m[2], m[3]);
  // 8 位紧凑日期：20250101-20251231
  const re8 = /\b(\d{4})(\d{2})(\d{2})\b/g;
  while ((m = re8.exec(s))) push(m[1], m[2], m[3]);
  // Excel 日期序列号（5 位）：47299 → 以 1899-12-30 为基准（兼容 1900 闰年 bug）
  const reSerial = /\b(\d{5})\b/g;
  while ((m = reSerial.exec(s))) {
    const n = Number(m[1]);
    if (n < 30000 || n > 60000) continue;
    const dt = new Date(Date.UTC(1899, 11, 30) + n * 86400000);
    push(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }
  return found.length ? Math.max.apply(null, found) : null;
}
const ymdText = (n) => { const s = String(n); return s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8); };

const RULES = [
  {
    code: 'rule1', title: '规则一：使用状态为自用', fields: ['useStatus', 'rentedOut', 'leasedIn', 'rentTerm', 'rentParty', 'rentIncome', 'leaseTerm', 'leaseParty', 'leaseRent'],
    check(a) {
      if (String(a.useStatus || '').trim() !== '自用') return null;
      const bad = [];
      if (rentedYes(a.rentedOut)) bad.push('勾了「是否出租出借」，使用状态却是自用');
      if (leasedYes(a.leasedIn)) bad.push('勾了「是否租入借入」，使用状态却是自用');
      const leaseLike = [a.rentTerm, a.rentParty, a.rentIncome, a.leaseTerm, a.leaseParty, a.leaseRent];
      if (leaseLike.some((v) => !blank(v))) bad.push('出租出借/租入借入的期限、对象或租金有值，使用状态却是自用');
      return bad.length ? bad.join('；') : null;
    },
  },
  {
    code: 'rule2', title: '规则二：使用状态为闲置', fields: ['useStatus', 'idleLong', 'idleStage', 'idleLongStart', 'idleStageStart', 'rentedOut', 'leasedIn', 'rentTerm', 'rentParty', 'rentIncome', 'leaseTerm', 'leaseParty', 'leaseRent'],
    check(a) {
      if (String(a.useStatus || '').trim() !== '闲置') return null;
      const bad = [];
      if (!yes(a.idleLong) && !yes(a.idleStage)) bad.push('「是否长期闲置」「是否阶段性闲置」都为否，使用状态却是闲置');
      if (blank(a.idleLongStart) && blank(a.idleStageStart)) bad.push('长期/阶段性闲置起始时间均为空，需填报');
      if (rentedYes(a.rentedOut)) bad.push('勾了「是否出租出借」，使用状态却是闲置');
      if (leasedYes(a.leasedIn)) bad.push('勾了「是否租入借入」，使用状态却是闲置');
      const leaseLike = [a.rentTerm, a.rentParty, a.rentIncome, a.leaseTerm, a.leaseParty, a.leaseRent];
      if (leaseLike.some((v) => !blank(v))) bad.push('出租出借/租入借入的期限、对象或租金有值，使用状态却是闲置');
      return bad.length ? bad.join('；') : null;
    },
  },
  {
    code: 'rule3', title: '规则三：使用状态为出租/出借', fields: ['useStatus', 'rentedOut', 'leasedIn', 'rentParty', 'rentTerm', 'rentIncome'],
    check(a) {
      const st = String(a.useStatus || '').trim();
      if (st !== '出租' && st !== '出借') return null;
      const bad = [];
      if (!rentedYes(a.rentedOut)) bad.push('「是否出租出借」为否，使用状态却是出租/出借');
      if (leasedYes(a.leasedIn)) bad.push('勾了「是否租入借入」，与出租/出借状态冲突');
      if (blank(a.rentParty)) bad.push('「出租出借单位（个人）」为空，需填报');
      if (blank(a.rentTerm)) bad.push('「出租出借期限」为空，需填报');
      if (st === '出租') {
        const inc = num(a.rentIncome);
        if (inc === null) bad.push('使用状态为出租但「出租收益（元）」为空，需填报（无收益应改为出借）');
        else if (inc === 0) bad.push('使用状态为出租但出租收益为 0（无收益应改为出借）');
      }
      return bad.length ? bad.join('；') : null;
    },
  },
  {
    code: 'rule4', title: '规则四：使用状态为租入/借入', fields: ['useStatus', 'leasedIn', 'leaseParty', 'leaseTerm', 'leaseRent'],
    check(a) {
      const st = String(a.useStatus || '').trim();
      if (st !== '租入' && st !== '借入') return null;
      const bad = [];
      if (!leasedYes(a.leasedIn)) bad.push('「是否租入借入」为否，使用状态却是租入/借入');
      if (blank(a.leaseParty)) bad.push('「租入借入单位（个人）」为空，需填报');
      if (blank(a.leaseTerm)) bad.push('「租入借入期限」为空，需填报');
      if (st === '租入') {
        const rent = num(a.leaseRent);
        if (rent === null) bad.push('使用状态为租入但「租入租金（元）」为空，需填报（租金为 0 应改为借入）');
        else if (rent === 0) bad.push('使用状态为租入但租入租金为 0（应改为借入）');
      }
      return bad.length ? bad.join('；') : null;
    },
  },
  {
    code: 'rule5', title: '规则五：使用状态为其他', fields: ['useStatus', 'useStatusDetail', 'idleLong', 'idleStage', 'leasedIn'],
    check(a) {
      if (String(a.useStatus || '').trim() !== '其他') return null;
      const bad = [];
      if (blank(a.useStatusDetail)) bad.push('「详细使用状态」为空，需注明具体情况（如已拆除、置换过程中等）');
      if (yes(a.idleLong) || yes(a.idleStage)) bad.push('勾了长期/阶段性闲置，使用状态却是其他');
      if (leasedYes(a.leasedIn)) bad.push('勾了「是否租入借入」，使用状态却是其他');
      return bad.length ? bad.join('；') : null;
    },
  },
  {
    code: 'rule6', title: '规则六：有产权时产权形式、证号不得为空', fields: ['hasTitle', 'titleType', 'titleNo'],
    check(a) {
      if (!titled(a.hasTitle)) return null;
      const bad = [];
      if (blank(a.titleType)) bad.push('「产权形式」为空，需填报');
      if (blank(a.titleNo)) bad.push('「产权证号」为空，需填报');
      return bad.length ? bad.join('；') : null;
    },
  },
  {
    code: 'rule7', title: '规则七：投入使用日期、取得日期不得为空', fields: ['useDate', 'acquireDate'],
    check(a) {
      const bad = [];
      if (blank(a.useDate)) bad.push('「投入使用日期」为空，需填报');
      if (blank(a.acquireDate)) bad.push('「取得日期」为空，需填报');
      return bad.length ? bad.join('；') : null;
    },
  },
  {
    code: 'rule8', title: '规则八：大修时时间、金额不得为空（金额<100需核实）', fields: ['overhauled', 'overhaulDate', 'overhaulAmount'],
    check(a) {
      if (!yes(a.overhauled)) return null;
      const bad = [];
      if (blank(a.overhaulDate)) bad.push('「大修时间」为空，需填报');
      const amt = num(a.overhaulAmount);
      if (amt === null) bad.push('「大修金额（元）」为空，需填报');
      else if (amt < 100) bad.push(`大修金额 ${amt} 元小于 100，需重新核实`);
      return bad.length ? bad.join('；') : null;
    },
  },
  {
    code: 'rule9', title: '规则九：混合使用时备注需说明', fields: ['mixedUse', 'remark'],
    check(a) {
      if (!yes(a.mixedUse)) return null;
      return blank(a.remark) ? '勾了「是否混合使用」，但「备注」为空，需标明混合使用的详细情况' : null;
    },
  },
  {
    code: 'rule10', title: '规则十：当前使用状态填写规范', fields: ['useStatus', 'useStatusDetail'],
    check(a) {
      const st = String(a.useStatus || '').trim();
      if (!st || VALID_STATUS.indexOf(st) >= 0) return null;
      return `当前使用状态「${st}」填写不规范（应为自用/闲置/出租/出借/租入/借入/其他），请归入其他类并在详细使用情况中说明`;
    },
  },
  {
    code: 'rule11', title: '规则十一：资产编号不能为空', fields: ['assetNo'],
    check(a) {
      return blank(a.assetNo) ? '「资产编号」为空，需填报' : null;
    },
  },
  {
    code: 'rule12', title: '规则十二：取得日期不得晚于投入使用日期', fields: ['acquireDate', 'useDate'],
    check(a) {
      const acq = dateVal(a.acquireDate);
      const use = dateVal(a.useDate);
      if (!acq || !use) return null; // 空值由规则七负责，这里只比日期先后
      // 统一成可比较的 YYYYMMDD
      const key = (s) => {
        const m = String(s).match(/^(\d{4})[-\/.年](\d{1,2})[-\/.月](\d{1,2})/);
        return m ? Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3]) : null;
      };
      const ka = key(acq), ku = key(use);
      if (ka === null || ku === null || ka <= ku) return null;
      return `取得日期（${acq}）晚于投入使用日期（${use}）：取得日期即房产建成日期，投入使用日期为房产使用日期或租入借入日期，请核实`;
    },
  },
  {
    code: 'rule13', title: '规则十三：出租出借/租入借入截止期限已过期（且未标注长期）', fields: ['useStatus', 'rentTerm', 'leaseTerm'],
    check(a) {
      const st = String(a.useStatus || '').trim();
      const today = Number(time.todayDate().replace(/-/g, ''));
      const bad = [];
      if (st === '出租' || st === '出借') {
        const d = termDeadline(a.rentTerm);
        if (d !== null && d < today) bad.push(`使用状态为${st}，但出租出借截止期限 ${escTerm(a.rentTerm)}（${ymdText(d)}）早于今天，且未标注「长期」，请核实是否已续期或更新状态`);
      }
      if (st === '租入' || st === '借入') {
        const d = termDeadline(a.leaseTerm);
        if (d !== null && d < today) bad.push(`使用状态为${st}，但租入借入截止期限 ${escTerm(a.leaseTerm)}（${ymdText(d)}）早于今天，且未标注「长期」，请核实是否已续期或更新状态`);
      }
      return bad.length ? bad.join('；') : null;
    },
  },
  {
    code: 'rule14', title: '规则十四：产权面积不能为空', fields: ['area'],
    check(a) {
      return blank(a.area) ? '「产权面积（㎡）」为空，需填报' : null;
    },
  },
];
/** 期限文本用于提示时的简短展示（截断，避免超长区间刷屏） */
function escTerm(v) { const s = String(v == null ? '' : v).trim(); return '「' + (s.length > 40 ? s.slice(0, 40) + '…' : s) + '」'; }

/** 对单条资产跑全部规则，返回命中的问题数组（无问题返回空数组） */
function checkAsset(a) {
  const out = [];
  for (const r of RULES) {
    let hint = null;
    try { hint = r.check(a); } catch (e) { hint = null; }
    if (hint) out.push({ code: r.code, title: r.title, fields: r.fields, hint });
  }
  return out;
}

/** 对一批资产做检测，返回按规则分组的汇总 + 明细 */
function checkAll(assets) {
  const groups = new Map();
  RULES.forEach((r) => groups.set(r.code, {
    code: r.code, title: r.title, fields: r.fields, count: 0, samples: [],
  }));
  let checked = 0, problems = 0, affected = 0;
  for (const a of assets || []) {
    checked++;
    const issues = checkAsset(a);
    if (!issues.length) continue;
    affected++;
    problems += issues.length;
    for (const p of issues) {
      const g = groups.get(p.code);
      g.count++;
      if (g.samples.length < 20) {
        g.samples.push({
          id: a.id, name: a.name || a.sysName || a.assetNo || '未命名资产',
          unit: a.unit || '', assetNo: a.assetNo || '', hint: p.hint,
        });
      }
    }
  }
  const rules = RULES.map((r) => groups.get(r.code)).filter((g) => g.count > 0);
  return { checked, problems, affected, rules };
}

module.exports = { RULES, VALID_STATUS, checkAsset, checkAll };
