'use strict';
/* 麒麟安装包专用：给内置 MySQL 的 root 设置密码并建库。
   仅在首次初始化（空密码）时由 install.sh 调用一次；密码通过环境变量 DB_ROOT_PASSWORD 传入。
   走项目自带 node + mysql2，不调用 mysql 命令行（其 libtinfo.so.5 在麒麟上不一定有）。 */
const mysql = require('mysql2/promise');

const PW = process.env.DB_ROOT_PASSWORD;
if (!PW) { console.error('缺少 DB_ROOT_PASSWORD'); process.exit(1); }

function q(s) { return "'" + String(s).replace(/\\/g, '\\\\').replace(/'/g, "''") + "'"; }

(async () => {
  // 首次初始化后 root@localhost 是空密码。走 unix socket 连接最稳，
  // 不受 skip_name_resolve 影响（socket 连接按 localhost 匹配 root@localhost）。
  const c = await mysql.createConnection({
    socketPath: '/run/house-land-mysql/mysql.sock', user: 'root', password: '',
    multipleStatements: true, connectTimeout: 5000,
  });
  // 改 localhost 的密码（保持 mysql_native_password，与项目其它安装包一致）
  await c.query('ALTER USER ' + q('root') + '@' + q('localhost') + ' IDENTIFIED WITH mysql_native_password BY ' + q(PW));
  // 建 TCP 连接用的 root@127.0.0.1（skip_name_resolve 时精确匹配它）
  await c.query('CREATE USER IF NOT EXISTS ' + q('root') + '@' + q('127.0.0.1') + ' IDENTIFIED WITH mysql_native_password BY ' + q(PW));
  await c.query('ALTER USER ' + q('root') + '@' + q('127.0.0.1') + ' IDENTIFIED WITH mysql_native_password BY ' + q(PW));
  await c.query('GRANT ALL PRIVILEGES ON *.* TO ' + q('root') + '@' + q('127.0.0.1') + ' WITH GRANT OPTION');
  await c.query('CREATE DATABASE IF NOT EXISTS `house_land` DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci');
  await c.query('FLUSH PRIVILEGES');
  await c.end();

  // 用新密码复连验证
  const v = await mysql.createConnection({ host: '127.0.0.1', port: 3306, user: 'root', password: PW });
  await v.query('SELECT 1');
  await v.end();
  console.log('[house-land] 数据库 root 密码已设置，house_land 库已建立');
})().catch((e) => { console.error('[house-land] 初始化失败：' + e.message); process.exit(1); });
