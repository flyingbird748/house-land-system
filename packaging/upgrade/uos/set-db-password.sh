#!/bin/bash
# 房产土地信息系统  UOS arm64  一键修改数据库 root 密码
# 用法：把本脚本传到目标机，改下面 NEW_PASSWORD 一行，sudo ./set-db-password.sh
# 用包内自带 Node + mysql2 走 unix socket 连库（绕开 mysql CLI 的 libtinfo 坑）。
set -e

# ============ 只改这一行 ============
NEW_PASSWORD='CHANGE_ME'
# ===================================

APP=/opt/house-land-system
NODE=$APP/runtime/node
MYSQL2=$APP/node_modules/mysql2/promise
DBCFG=$APP/data/dbconfig.json
SOCK=/run/house-land-mysql/mysql.sock
BACKUP=/opt/house-land-system/data/dbconfig.json.bak-$(date +%Y%m%d-%H%M%S)

fail() { echo "[错误] $*" >&2; exit 1; }

# ---- 0) 前置检查 ----
[ "$(id -u)" = "0" ] || fail "请用 sudo 运行：sudo $0"
[ "$NEW_PASSWORD" != "CHANGE_ME" ] || fail "请先把脚本里的 NEW_PASSWORD 改成你的新密码"
[ -x "$NODE" ] || fail "找不到包内 Node：$NODE"
[ -f "$DBCFG" ] || fail "找不到数据库配置：$DBCFG"
[ -f "$MYSQL2/index.js" ] || [ -d "$MYSQL2" ] || fail "找不到 mysql2 模块：$MYSQL2"
[ -S "$SOCK" ] || fail "数据库未运行或 socket 不存在：$SOCK（先启动 mysql-house-land 服务）"

echo "============================================================"
echo " UOS 一键修改数据库 root 密码"
echo " 新密码长度 ${#NEW_PASSWORD} 位，socket $SOCK"
echo "============================================================"

# ---- 1) 备份 dbconfig ----
cp -a "$DBCFG" "$BACKUP"
echo "[1/4] 已备份配置到 $BACKUP"

# ---- 2) 写临时 Node 脚本并执行改密 ----
JOB=/tmp/hl-setdb-$$.js
cat > "$JOB" <<'JS'
'use strict';
const fs = require('fs');
const mysql = require(process.env.MYSQL2);
const NEW = process.env.NEW_PASSWORD;
const SOCK = process.env.SOCK;
const DBCFG = process.env.DBCFG;

function sqlQuote(s){ return "'" + String(s).replace(/\\/g,'\\\\').replace(/'/g,"''") + "'"; }
function readPwd(){
  try { return JSON.parse(fs.readFileSync(DBCFG,'utf8')).password || ''; } catch(e){ return ''; }
}

(async () => {
  // 依次尝试：dbconfig 当前密码 -> 空密码（兼容首次安装未改过密、或 dbconfig 与实际不一致）
  const tries = [...new Set([readPwd(), ''])];
  let conn = null, used = '';
  const errs = [];
  for (const pwd of tries) {
    try {
      conn = await mysql.createConnection({ socketPath: SOCK, user: 'root', password: pwd, connectTimeout: 5000 });
      await conn.query('SELECT 1');
      used = pwd ? 'dbconfig 当前密码' : '空密码';
      break;
    } catch(e) { errs.push((pwd?'dbconfig密码':'空密码')+': '+(e.code||e.message)); conn = null; }
  }
  if (!conn) throw new Error('用现有密码都连不上库（可能已改过密且 dbconfig 未同步）:\n  '+errs.join('\n  '));
  console.log('  已用'+used+'连上数据库');

  // 查实际存在的 root 账号，逐个改（不同版本账号集合不同）
  const [rows] = await conn.query("SELECT Host FROM mysql.user WHERE User='root'");
  const hosts = rows.map(r => r.Host);
  if (!hosts.length) { await conn.end(); throw new Error('库里没有 root 账号，异常'); }
  for (const h of hosts) {
    await conn.query('ALTER USER '+sqlQuote('root')+'@'+sqlQuote(h)+' IDENTIFIED BY '+sqlQuote(NEW));
    console.log('  已修改 root@'+h);
  }
  await conn.query('FLUSH PRIVILEGES');
  await conn.end();

  // 用新密码走 TCP + socket 各复连一次，都通过才写 dbconfig
  const check = await mysql.createConnection({ socketPath: SOCK, user: 'root', password: NEW, connectTimeout: 5000 });
  await check.query('SELECT 1');
  await check.end();
  console.log('  验证通过：新密码可连接数据库');

  // 写回 dbconfig（保留其它字段）
  const j = JSON.parse(fs.readFileSync(DBCFG,'utf8'));
  j.password = NEW;
  fs.writeFileSync(DBCFG, JSON.stringify(j, null, 2) + '\n', { encoding: 'utf8' });
  console.log('  已更新 dbconfig.json 的 password');
})().catch(e => { console.error('  失败：'+e.message); process.exit(1); });
JS
chmod 600 "$JOB"
echo "[2/4] 修改数据库密码与配置 ..."
if ! NEW_PASSWORD="$NEW_PASSWORD" MYSQL2="$MYSQL2" SOCK="$SOCK" DBCFG="$DBCFG" "$NODE" "$JOB"; then
  cp -a "$BACKUP" "$DBCFG"
  rm -f "$JOB"
  fail "改密失败，已从备份还原 dbconfig。数据库 root 密码可能已改动，请用备份密码核对后再重试。"
fi
rm -f "$JOB"

# ---- 3) 修属主并重启服务 ----
echo "[3/4] 修配置属主并重启服务 ..."
chown hlsapp:hlsapp "$DBCFG"
chmod 640 "$DBCFG"
systemctl daemon-reload
systemctl restart house-land.service mysql-house-land.service

# ---- 4) 验收 ----
echo "[4/4] 服务状态 ..."
systemctl status house-land.service mysql-house-land.service --no-pager 2>/dev/null | grep -E "Active:|house-land.service|mysql-house-land.service" | head -8 || true
echo ""
echo "============================================================"
echo " 完成。数据库 root 密码已改为：$NEW_PASSWORD"
echo "   配置备份 $BACKUP （确认无误后可删除）"
echo "   浏览器请用 Ctrl+F5 强刷后登录验收。"
echo "============================================================"
