#!/bin/bash
# 房产土地信息系统 —— 麒麟 V10 SP3 arm64 离线一键安装包
# 用法：解压后 sudo ./install.sh
# 全离线：内置 MySQL 8.0.41 (arm64) + Node 22 (arm64) + 应用，不联网、不装托盘（服务器版无桌面）。
# 数据库 root 密码预置为脚本里的 DB_PASSWORD 值，dbconfig.json 同步写入。
set -e

DB_PASSWORD='1Hmzj'

APP=/opt/house-land-system
MYSQL_DIR=/opt/mysql-8.0.41
DATADIR=/var/lib/house-land-mysql
MYCNF=/etc/house-land/my.cnf
NODE=$APP/runtime/node
MYSQL_USER=hlsmysql
APP_USER=hlsapp
HERE=$(cd "$(dirname "$0")" && pwd)

echo "============================================================"
echo "  房产土地信息系统 1.4.13 — 麒麟 V10 arm64 离线安装"
echo "============================================================"

# ---- 0) 环境检查 ----
if [ "$(id -u)" != "0" ]; then
  echo "[错误] 请用 root 或 sudo 运行：sudo ./install.sh" >&2
  exit 1
fi
ARCH=$(uname -m)
if [ "$ARCH" != "aarch64" ]; then
  echo "[错误] 本包仅适用于 arm64 (aarch64)，当前架构 $ARCH" >&2
  exit 1
fi
for lib in libaio.so.1 libnuma.so.1 libstdc++.so.6; do
  if ! ldconfig -p 2>/dev/null | grep -q "$lib"; then
    echo "[警告] 系统缺少 $lib，MySQL 可能无法启动，请确认已安装依赖" >&2
  fi
done

# ---- 1) 处理麒麟预装 MariaDB 占用 3306 ----
echo "[1/9] 检查 3306 端口 ..."
if timeout 2 bash -c 'cat < /dev/null > /dev/tcp/127.0.0.1/3306' 2>/dev/null; then
  echo "检测到 3306 已被占用，尝试停止系统预装的 MariaDB/MySQL ..."
  for svc in mariadb mysqld mysql mariadb.service; do
    systemctl stop "$svc" >/dev/null 2>&1 || true
    systemctl disable "$svc" >/dev/null 2>&1 || true
  done
  sleep 2
fi
if timeout 2 bash -c 'cat < /dev/null > /dev/tcp/127.0.0.1/3306' 2>/dev/null; then
  echo "[错误] 3306 仍被占用。请先手动停用占用 3306 的服务后重试。" >&2
  echo "  排查：ss -lntp | grep 3306 / systemctl list-units | grep -iE 'maria|mysql'" >&2
  exit 1
fi

# ---- 2) 安装应用本体 ----
echo "[2/9] 安装应用到 $APP ..."
mkdir -p "$APP"
cp -a "$HERE/app/." "$APP/"
chmod 755 "$APP/runtime/node" "$APP/bin/start.sh" "$APP/bin/stop.sh" 2>/dev/null || true

# ---- 3) 解压内置 MySQL ----
echo "[3/9] 解压内置 MySQL 8.0.41 (arm64) ..."
if [ ! -x "$MYSQL_DIR/bin/mysqld" ]; then
  mkdir -p /opt
  tar -xzf "$APP/vendor/mysql-arm64.tar.gz" -C /opt
  chown -R root:root "$MYSQL_DIR"
fi
chmod 755 "$MYSQL_DIR/bin/mysqld" 2>/dev/null || true

# ---- 4) 创建运行用户与目录 ----
echo "[4/9] 创建运行用户与数据目录 ..."
id -u $MYSQL_USER >/dev/null 2>&1 || useradd -r -s /sbin/nologin $MYSQL_USER
id -u $APP_USER   >/dev/null 2>&1 || useradd -r -s /sbin/nologin $APP_USER
mkdir -p "$DATADIR" /var/log/house-land-mysql /var/log/house-land-system \
         /run/house-land-mysql /etc/house-land "$APP/data/images"
chown -R $MYSQL_USER:$MYSQL_USER "$DATADIR" /var/log/house-land-mysql /run/house-land-mysql
chown -R $APP_USER:$APP_USER /var/log/house-land-system "$APP/data"
chmod 750 "$DATADIR"

# ---- 5) 安装配置与服务单元 ----
echo "[5/9] 安装配置与 systemd 服务 ..."
cp "$HERE/config/my.cnf" "$MYCNF"
cp "$HERE/systemd/house-land.service" /usr/lib/systemd/system/house-land.service
cp "$HERE/systemd/mysql-house-land.service" /usr/lib/systemd/system/mysql-house-land.service
install -m 755 "$HERE/bin/house-land" /usr/bin/house-land

# ---- 6) 初始化数据库（仅首次，升级保留数据）----
echo "[6/9] 初始化数据库（仅首次）..."
FIRST_INIT=0
if [ ! -d "$DATADIR/mysql" ]; then
  FIRST_INIT=1
  "$MYSQL_DIR/bin/mysqld" --defaults-file="$MYCNF" --initialize-insecure \
    --user=$MYSQL_USER --basedir="$MYSQL_DIR" --datadir="$DATADIR"
fi

# ---- 7) 启动数据库；首次则设置 root 密码 ----
echo "[7/9] 启动内置 MySQL ..."
systemctl daemon-reload
systemctl enable --now mysql-house-land.service

if [ "$FIRST_INIT" = "1" ]; then
  # 首次初始化：等待空密码可连（走 socket，不受 skip_name_resolve 影响）
  PROBE="const m=require('$APP/node_modules/mysql2/promise');m.createConnection({socketPath:'/run/house-land-mysql/mysql.sock',user:'root',password:'',connectTimeout:2000}).then(c=>c.end()).then(()=>process.exit(0)).catch(()=>process.exit(1));"
  ok=0
  for i in $(seq 1 60); do
    if "$NODE" -e "$PROBE" >/dev/null 2>&1; then ok=1; break; fi
    sleep 1
  done
  if [ "$ok" != "1" ]; then
    echo "[错误] 数据库 60 秒内无法用空密码连接。" >&2
    echo "  日志：journalctl -u mysql-house-land；/var/log/house-land-mysql/error.log" >&2
    exit 1
  fi
  echo "  首次初始化：设置 root 密码为 $DB_PASSWORD ..."
  DB_ROOT_PASSWORD="$DB_PASSWORD" "$NODE" "$APP/tools/init-db-kylin.js"
else
  # 升级安装：数据目录已存在，沿用旧密码，等待数据库起来即可
  ok=0
  for i in $(seq 1 60); do
    if [ -S /run/house-land-mysql/mysql.sock ]; then ok=1; break; fi
    sleep 1
  done
  if [ "$ok" != "1" ]; then
    echo "[错误] 数据库 60 秒内未就绪，请检查日志。" >&2
    echo "  journalctl -u mysql-house-land；/var/log/house-land-mysql/error.log" >&2
    exit 1
  fi
  echo "  检测到已有数据库，保留原数据与原密码，跳过初始化。"
fi

# ---- 8) 写 dbconfig.json（首次覆盖，升级保留）并建表 ----
echo "[8/9] 写应用配置并建表 ..."
if [ "$FIRST_INIT" = "1" ] || [ ! -f "$APP/data/dbconfig.json" ]; then
  cat > "$APP/data/dbconfig.json" <<JSON
{
  "host": "127.0.0.1",
  "port": 3306,
  "user": "root",
  "password": "$DB_PASSWORD",
  "database": "house_land",
  "charset": "utf8mb4",
  "connectionLimit": 10
}
JSON
else
  echo "  升级安装：保留原有 dbconfig.json（含已改过的密码）。"
fi
chown $APP_USER:$APP_USER "$APP/data/dbconfig.json"
chmod 640 "$APP/data/dbconfig.json"
cd "$APP"
runuser -u $APP_USER -- "$NODE" "$APP/tools/init-db.js"

# ---- 9) 启动应用服务 ----
echo "[9/9] 启动应用服务 ..."
systemctl enable --now house-land.service

IP=$(hostname -I 2>/dev/null | awk '{print $1}')
echo ""
echo "============================================================"
echo "  安装完成"
echo "  本机访问   http://127.0.0.1:8789"
if [ -n "$IP" ]; then echo "  局域网访问 http://$IP:8789"; fi
echo "  后台账号   admin / admin123 （首次登录请修改）"
if [ "$FIRST_INIT" = "1" ]; then
  echo "  数据库     MySQL 8.0.41，root 密码已设为：$DB_PASSWORD"
else
  echo "  数据库     MySQL 8.0.41（沿用原有 root 密码）"
fi
echo "  服务       systemctl status house-land mysql-house-land"
echo "  日志       journalctl -u house-land -f"
echo "             /var/log/house-land-mysql/error.log"
echo "============================================================"
