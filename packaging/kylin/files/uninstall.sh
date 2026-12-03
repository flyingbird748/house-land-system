#!/bin/bash
# 房产土地信息系统 —— 麒麟 arm64 卸载脚本
# 用法：sudo ./uninstall.sh
# 默认保留数据（数据库 /var/lib/house-land-mysql 与 data/），只移除程序与服务。
set -e
APP=/opt/house-land-system
MYSQL_DIR=/opt/mysql-8.0.41
DATADIR=/var/lib/house-land-mysql

if [ "$(id -u)" != "0" ]; then
  echo "[错误] 请用 root 或 sudo 运行" >&2
  exit 1
fi

echo "此操作将停止并移除房产土地信息系统的服务与程序文件。"
echo "默认保留数据库数据（$DATADIR）与应用数据（$APP/data）。"
printf "确定继续？[y/N] "
read -r ans
case "$ans" in
  y|Y|yes|YES) ;;
  *) echo "已取消"; exit 0 ;;
esac

systemctl disable --now house-land.service >/dev/null 2>&1 || true
systemctl disable --now mysql-house-land.service >/dev/null 2>&1 || true
rm -f /usr/lib/systemd/system/house-land.service \
      /usr/lib/systemd/system/mysql-house-land.service \
      /usr/bin/house-land
systemctl daemon-reload
rm -rf "$APP"
rm -rf "$MYSQL_DIR"
rm -f /etc/house-land/my.cnf

echo "已卸载程序与服务。"
echo "数据库数据仍保留在 $DATADIR；如需彻底删除（含全部资产数据），请手动执行：rm -rf $DATADIR"
