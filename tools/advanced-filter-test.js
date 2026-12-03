'use strict';
/* 自定义筛选解析器单测：功能 + SQL 注入防护（纯函数，不需数据库） */
const repo = require('../server/lib/repo.js');
const f = repo.buildAdvancedFilter;
let pass = 0, fail = 0;
function t(name, raw, check) {
  const got = f(raw);
  const ok = check(got);
  console.log((ok ? 'PASS' : 'FAIL'), name, '| sql=', JSON.stringify(got.sql), 'params=', JSON.stringify(got.params));
  ok ? pass++ : fail++;
}
const J = (rules) => JSON.stringify({ rules });

t('eq 单条', J([{ field: 'useStatus', op: 'eq', value: '出租' }]),
  (g) => g.sql === '(`use_status` = ?)' && g.params[0] === '出租');
t('contains', J([{ field: 'name', op: 'contains', value: '楼' }]),
  (g) => g.sql.indexOf('LIKE ?') >= 0 && g.params[0] === '%楼%');
t('AND+OR 组合', J([
  { field: 'category', op: 'eq', value: '土地' },
  { field: 'area', op: 'gt', value: 100, join: 'AND' },
  { field: 'useStatus', op: 'eq', value: '闲置', join: 'OR' },
]), (g) => g.sql.indexOf(' AND ') >= 0 && g.sql.indexOf(' OR ') >= 0 && g.params.length === 3);
t('数值 gt 转数字', J([{ field: 'area', op: 'gt', value: '120.5' }]),
  (g) => g.params[0] === 120.5);
t('房龄用表达式', J([{ field: 'age', op: 'gte', value: 10 }]),
  (g) => g.sql.indexOf('TIMESTAMPDIFF') >= 0);
t('isempty 无值', J([{ field: 'remark', op: 'isempty' }]),
  (g) => g.sql.indexOf('IS NULL') >= 0 && g.params.length === 0);
t('notcontains', J([{ field: 'useUnit', op: 'notcontains', value: '临时' }]),
  (g) => g.sql.indexOf('NOT LIKE') >= 0 && g.params[0] === '%临时%');

// ---- 注入防护 ----
t('伪造字段被忽略', J([{ field: 'name; DROP TABLE assets--', op: 'eq', value: 'x' }]),
  (g) => g.sql === '');
t('伪造运算符被忽略', J([{ field: 'name', op: 'eq); DROP TABLE assets;--', value: 'x' }]),
  (g) => g.sql === '');
t('注入值被参数化', J([{ field: 'name', op: 'eq', value: "' OR '1'='1" }]),
  (g) => g.sql === '(`name` = ?)' && g.params[0] === "' OR '1'='1" && g.sql.indexOf(' OR ') < 0);
t('非白名单字段忽略', J([{ field: 'password', op: 'eq', value: 'x' }]),
  (g) => g.sql === '');
t('非法 JSON', '{bad json', (g) => g.sql === '');
t('数值非法值忽略', J([{ field: 'area', op: 'gt', value: 'abc' }]),
  (g) => g.sql === '');
t('超过30条忽略', J(Array.from({ length: 31 }, () => ({ field: 'name', op: 'eq', value: 'x' }))),
  (g) => g.sql === '');
t('空 rules', J([]), (g) => g.sql === '');
t('null 入参', null, (g) => g.sql === '');

console.log('=== 合计 ' + pass + ' PASS / ' + fail + ' FAIL ===');
process.exit(fail ? 1 : 0);
