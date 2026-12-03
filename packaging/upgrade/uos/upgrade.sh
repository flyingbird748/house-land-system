#!/bin/bash
# 房产土地信息系统  UOS arm64  一键增量升级  1.4.12 -> 1.4.13
# 用法：先把本 zip 完整解压到任意临时目录，再执行  sudo ./upgrade.sh
# 只覆盖 server/ web/ tools/ 程序文件，绝不碰 data/、dbconfig.json、图片与数据库。
# 备份可选（运行时询问，或用 --backup=full|data|none 指定，跳过交互）。
set -e

APP=/opt/house-land-system
APP_USER=hlsapp
SELF_DIR=$(cd "$(dirname "$0")" && pwd)
STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP=""     # 备份目录；仅在用户选择备份后赋值（trap 与结尾提示据此判断）
BACKUP_MODE=""  # full | data | none

fail() { echo "[错误] $*" >&2; exit 1; }
trap 'echo "" >&2; if [ -n "$BACKUP" ]; then echo "[升级失败] 服务可能已停止。可从备份恢复：sudo systemctl stop house-land mysql-house-land; sudo rm -rf \"$APP\"; sudo mv \"$BACKUP\" \"$APP\"; sudo systemctl start mysql-house-land house-land" >&2; else echo "[升级失败] 服务可能已停止，且本次未创建备份。请检查日志：journalctl -u house-land -n 50；/var/log/house-land-system/server.log" >&2; fi' ERR

# ---- 参数解析：--backup=full|data|none（可选，用于跳过交互）----
for arg in "$@"; do
  case "$arg" in
    --backup=full) BACKUP_MODE=full ;;
    --backup=data) BACKUP_MODE=data ;;
    --backup=none) BACKUP_MODE=none ;;
    --backup=*)
      echo "[错误] 无效的备份选项：$arg（应为 --backup=full|data|none）" >&2
      exit 2 ;;
    *) echo "[错误] 未知参数：$arg" >&2; exit 2 ;;
  esac
done

# ---- 0) 前置检查 ----
if [ "$(id -u)" != "0" ]; then
  echo "请用 sudo 运行：sudo $0" >&2
  exit 1
fi
if [ "$SELF_DIR" = "$APP" ]; then
  fail "请不要直接把 zip 解压到安装目录 $APP 后运行；请解压到临时目录（如 /tmp/hl-upgrade）再运行本脚本。"
fi
if [ ! -d "$APP" ]; then
  fail "未找到安装目录 $APP，请先用完整离线包部署 1.4.12 或更高版本系统。"
fi
for d in server web tools; do
  [ -d "$SELF_DIR/$d" ] || fail "缺少 $SELF_DIR/$d ，请把升级包完整解压后再运行（不要用浏览器在线解压）。"
done

echo "============================================================"
echo " 房产土地信息系统  UOS arm64  一键增量升级  1.4.12 -> 1.4.13"
echo " 安装目录 $APP"
echo "============================================================"

# ---- 1) 备份（用户选择）----
# 说明：本升级只覆盖 server/ web/ tools/，data/ 与数据库本就不动；
# 备份的目的是万一升级失败能回滚，是否备份、备份多少由用户决定。
echo "[1/6] 数据备份设置 ..."
if [ -z "$BACKUP_MODE" ]; then
  echo "  升级会覆盖程序文件，但不会改动 data/、配置和数据库。"
  echo "  为防万一，建议先备份。请选择："
  echo "    1) 完整备份（程序 + data，最稳妥，占空间较多）［默认］"
  echo "    2) 仅备份 data（业务数据/配置/图片，快，推荐日常升级）"
  echo "    3) 不备份（跳过，升级失败将无法回滚）"
  printf "  请输入 1/2/3（直接回车=1）："
  if read -r _bk_ans; then :; else _bk_ans=""; fi
  case "$_bk_ans" in
    2) BACKUP_MODE=data ;;
    3) BACKUP_MODE=none ;;
    *) BACKUP_MODE=full ;;
  esac
fi
case "$BACKUP_MODE" in
  full)
    BACKUP=/opt/house-land-system.bak-$STAMP
    echo "  正在完整备份（程序 + data）到 $BACKUP ..."
    cp -a "$APP" "$BACKUP" || fail "备份失败，已中止升级（未改动任何文件）"
    echo "  已备份到 $BACKUP"
    ;;
  data)
    BACKUP=/opt/house-land-data.bak-$STAMP
    mkdir -p "$BACKUP" || fail "创建备份目录失败，已中止升级"
    echo "  正在备份 data/ 到 $BACKUP ..."
    cp -a "$APP/data/." "$BACKUP/" || fail "备份 data 失败，已中止升级（未改动任何文件）"
    echo "  已备份 data/ 到 $BACKUP"
    ;;
  none)
    echo "  已选择不备份。升级失败时将无法自动回滚，请自行确保有其他数据保全手段。"
    ;;
esac

# 备份归真实登录用户：cp -a 会保留 root/hlsapp 属主，普通用户在文件管理器里删不掉。
# 把备份属主改成登录用户，确认升级无误后可直接删除，无需 sudo。
if [ -n "$BACKUP" ] && [ -d "$BACKUP" ]; then
  BK_USER="${SUDO_USER:-}"
  if [ -z "$BK_USER" ] || [ "$BK_USER" = "root" ]; then
    BK_USER=$(logname 2>/dev/null || true)
  fi
  if [ -z "$BK_USER" ] || [ "$BK_USER" = "root" ]; then
    BK_USER=$(awk -F: '$3>=1000 && $3<65534 && $6!="" {print $1; exit}' /etc/passwd 2>/dev/null || true)
  fi
  if [ -n "$BK_USER" ] && [ "$BK_USER" != "root" ] && id "$BK_USER" >/dev/null 2>&1; then
    chown -R "$BK_USER":"$BK_USER" "$BACKUP" 2>/dev/null || \
      echo "  [提示] 备份属主调整失败，删除时需用 sudo rm -rf $BACKUP"
    echo "  备份已归属用户 $BK_USER，可直接删除（无需 sudo）"
  fi
fi

# ---- 2) 停服务 ----
echo "[2/6] 停止服务 ..."
systemctl stop house-land.service mysql-house-land.service 2>/dev/null || true

# ---- 3) 覆盖程序文件（不动 data/）----
echo "[3/6] 覆盖程序文件（保留 data/、配置、图片、数据库）..."
cp -a "$SELF_DIR/server/." "$APP/server/"
cp -a "$SELF_DIR/web/."   "$APP/web/"
cp -a "$SELF_DIR/tools/." "$APP/tools/"

# ---- 4) 权限 ----
echo "[4/6] 修正属主与权限 ..."
chown -R $APP_USER:$APP_USER "$APP/data"
chown -R root:root "$APP/server" "$APP/web" "$APP/tools"
# 关键：程序以 hlsapp 身份运行，所有 .js/.html 必须全局可读。
# 增量包里新增的文件可能带 0600 权限（仅属主可读），不修会导致服务启动
# 报 EACCES: permission denied, open '.../server/lib/xxx.js' 并反复重启。
chmod -R a+rX "$APP/server" "$APP/web" "$APP/tools"
find "$APP" -type f -name "*.sh" -exec chmod +x {} \;

# ---- 5) 起服务 ----
echo "[5/6] 启动服务 ..."
systemctl daemon-reload
systemctl start mysql-house-land.service
systemctl start house-land.service

# ---- 5.5) 自动安装托盘开机自启（装到真实登录用户，而非 root）----
# 升级脚本通常用 sudo 运行，$HOME 会是 /root，直接跑 install-autostart.sh 会装错地方。
# 这里显式解析真实用户：优先 SUDO_USER，其次 logname / 第一个有图形会话的用户。
echo "[5.5/6] 配置托盘开机自启 ..."
TRAY_USER="${SUDO_USER:-}"
if [ -z "$TRAY_USER" ] || [ "$TRAY_USER" = "root" ]; then
  TRAY_USER=$(logname 2>/dev/null || true)
fi
if [ -z "$TRAY_USER" ] || [ "$TRAY_USER" = "root" ]; then
  # 兜底：找第一个 UID>=1000 且有家目录的登录用户（桌面版通常就是它）
  TRAY_USER=$(awk -F: '$3>=1000 && $3<65534 && $6!="" {print $1; exit}' /etc/passwd 2>/dev/null || true)
fi
if [ -n "$TRAY_USER" ] && [ "$TRAY_USER" != "root" ] && [ -f "$APP/tools/tray/install-autostart.sh" ]; then
  bash "$APP/tools/tray/install-autostart.sh" "$TRAY_USER" 2>&1 | sed 's/^/  /' || \
    echo "  [警告] 托盘自启配置失败（不影响系统使用），可登录后手动运行：$APP/tools/tray/install-autostart.sh"
  echo "  托盘自启已配置给用户 $TRAY_USER，重启 / 下次登录后自动出现。"
else
  echo "  未识别到图形登录用户，跳过自启配置；登录后手动运行：bash $APP/tools/tray/install-autostart.sh"
fi

# ---- 6) 验收提示 ----
echo "[6/6] 状态检查 ..."
systemctl status house-land.service --no-pager 2>/dev/null | head -6 || true
IP=$(hostname -I 2>/dev/null | awk '{print $1}')
echo ""
echo "============================================================"
echo " 升级完成。"
echo "   本机访问   http://127.0.0.1:8789"
if [ -n "$IP" ]; then echo "   局域网访问 http://$IP:8789"; fi
echo "   请按 Ctrl+F5 强制刷新浏览器（前端有缓存）。"
case "$BACKUP_MODE" in
  full)
    echo "   回滚备份   $BACKUP （完整程序+data，确认无误后可删除）"
    echo "   回滚方法   sudo systemctl stop house-land mysql-house-land; sudo rm -rf $APP; sudo mv $BACKUP $APP; sudo systemctl start mysql-house-land house-land"
    ;;
  data)
    echo "   回滚备份   $BACKUP （仅 data/；程序可重新解压升级包覆盖）"
    echo "   回滚方法   停服务后把此目录内容 cp 回 $APP/data/"
    ;;
  none)
    echo "   本次未备份（按你的选择）。如需回滚请依赖你自己的数据保全手段。"
    ;;
esac
echo "   托盘自启   已为登录用户配置；重启 / 下次登录后自动出现。"
echo "             若未出现，登录后手动：bash $APP/tools/tray/install-autostart.sh；"
echo "             立即体验：bash $APP/tools/tray/start-tray.sh"
echo "============================================================"
