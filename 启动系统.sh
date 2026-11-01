#!/usr/bin/env bash
# ============================================================
#  房产土地信息管理系统 · 统信 UOS / Linux 一键启动脚本
#  与 Windows 版「启动系统.bat」功能一致：
#    1. 找 Node（PATH 里没有就依次试常见安装位置）
#    2. 缺 data/dbconfig.json 就生成默认配置
#    3. 缺 mysql2 依赖就自动 npm install
#    4. 检查数据库端口，没起来就尝试用 systemctl 拉起本机 MySQL
#    5. 首次运行自动建库建表（幂等）
#    6. 缺前端产物就自动构建
#    7. 启动服务并打开浏览器
#  停止服务：Ctrl + C
# ============================================================

cd "$(dirname "$0")" || exit 1

PROJECT_NAME="房产土地信息管理系统"
PORT=8787
DB_NAME="estate_admin"

say()  { printf '\033[36m[%s]\033[0m %s\n' "$1" "$2"; }
warn() { printf '\033[33m[提醒]\033[0m %s\n' "$1"; }
err()  { printf '\033[31m[错误]\033[0m %s\n' "$1"; }

# ---------- 1. Node ----------
NODE_EXE="$(command -v node 2>/dev/null || true)"
if [ -z "$NODE_EXE" ]; then
  for c in /usr/local/nodejs/bin/node /usr/bin/node /opt/node/bin/node; do
    if [ -x "$c" ]; then NODE_EXE="$c"; break; fi
  done
fi
if [ -z "$NODE_EXE" ]; then
  err "未找到 Node.js，请先安装 Node 18 及以上版本"
  echo "    安装方法见 docs/统信UOS部署指南.md「安装 Node.js」一节"
  exit 1
fi
say "Node" "$($NODE_EXE -v)（$NODE_EXE）"

# ---------- 2. 数据库连接配置 ----------
if [ ! -f data/dbconfig.json ]; then
  say "配置" "未找到 data/dbconfig.json，生成默认配置..."
  mkdir -p data
  cat > data/dbconfig.json <<EOF
{
  "host": "127.0.0.1",
  "port": 3306,
  "user": "root",
  "password": "",
  "database": "$DB_NAME",
  "charset": "utf8mb4",
  "connectionLimit": 10
}
EOF
  warn "已生成默认配置（本机 MySQL、root 空密码）。"
  warn "若 MariaDB 在别的机器、root 有密码、或使用了专用账号，请编辑 data/dbconfig.json 后重新运行。"
fi

# 从配置文件读取实际 host/port（后面探测端口用）
DB_HOST="$($NODE_EXE -e "try{const c=JSON.parse(require('fs').readFileSync('data/dbconfig.json','utf8'));console.log(c.host||'127.0.0.1')}catch(e){console.log('127.0.0.1')}" 2>/dev/null)"
DB_PORT="$($NODE_EXE -e "try{const c=JSON.parse(require('fs').readFileSync('data/dbconfig.json','utf8'));console.log(c.port||3306)}catch(e){console.log(3306)}" 2>/dev/null)"
[ -z "$DB_HOST" ] && DB_HOST="127.0.0.1"
[ -z "$DB_PORT" ] && DB_PORT="3306"

# ---------- 3. 依赖 ----------
if [ ! -d node_modules/mysql2 ]; then
  say "依赖" "安装数据库驱动 mysql2..."
  npm install --no-audit --no-fund || {
    err "npm install 失败。内网环境可先执行：npm config set registry https://registry.npmmirror.com"
    exit 1
  }
fi

# ---------- 4. 数据库 ----------
port_open() { (exec 3<>"/dev/tcp/$DB_HOST/$DB_PORT") 2>/dev/null; }

if ! port_open; then
  say "数据库" "$DB_HOST:$DB_PORT 未监听，尝试拉起本机 MariaDB 服务..."
  sudo systemctl start mariadb 2>/dev/null || sudo systemctl start mysql 2>/dev/null || sudo systemctl start mysqld 2>/dev/null || true
  for _ in $(seq 1 30); do
    port_open && break
    sleep 1
  done
fi

if port_open; then
  say "数据库" "$DB_HOST:$DB_PORT 已就绪"
else
  warn "连不上 $DB_HOST:$DB_PORT。"
  warn "本机 MariaDB 请执行：sudo systemctl start mariadb"
  warn "远程数据库请检查网络与 data/dbconfig.json；仍可继续启动，服务端会给出具体报错。"
fi

# ---------- 5. 建库建表（首次运行） ----------
if [ ! -f data/.db-initialized ]; then
  say "数据库" "首次运行，建库建表..."
  if "$NODE_EXE" tools/init-db.js; then
    touch data/.db-initialized
  else
    warn "初始化失败，请按上面的提示检查 data/dbconfig.json 后重试"
  fi
fi

# ---------- 6. 前端产物 ----------
if [ ! -f web/index.html ]; then
  say "前端" "构建前端页面..."
  "$NODE_EXE" tools/build.js || { err "前端构建失败"; exit 1; }
fi

# ---------- 7. 启动 ----------
URL="http://127.0.0.1:$PORT/"
( sleep 2
  xdg-open "$URL" >/dev/null 2>&1 \
    || sensible-browser "$URL" >/dev/null 2>&1 \
    || true ) &

cat <<EOF

====================================================
  $PROJECT_NAME 已启动
  浏览器访问：$URL
  首次登录账号：admin / admin123（登录后请立即改密）
  停止服务：Ctrl + C
====================================================
EOF

exec "$NODE_EXE" server/server.js
