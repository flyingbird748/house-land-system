#!/bin/bash
# 安装 UOS/Linux 托盘开机自启动。
# 用法（普通用户）：  bash install-autostart.sh
# 用法（升级脚本以 root 调用，装到真实登录用户）：  bash install-autostart.sh <用户名>
#   或由 sudo -u <用户> 调用（此时取 SUDO_USER 对应的家目录）。
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)

# 目标用户：优先命令行参数，其次 SUDO_USER，否则当前用户
TARGET_USER="${1:-${SUDO_USER:-}}"
if [ -n "$TARGET_USER" ] && [ "$(id -u)" = "0" ]; then
  USER_HOME=$(getent passwd "$TARGET_USER" | cut -d: -f6)
  [ -n "$USER_HOME" ] || { echo "[错误] 找不到用户 $TARGET_USER 的家目录" >&2; exit 1; }
else
  USER_HOME="$HOME"
fi

DEST="$USER_HOME/.config/autostart"
mkdir -p "$DEST"
# 把 desktop 里的安装路径替换为实际路径（兼容非默认安装目录）
sed "s|/opt/house-land-system|$ROOT|g" "$HERE/house-land-tray.desktop" > "$DEST/house-land-tray.desktop"
# 以 root 代装时修正属主，确保该用户能读到
if [ -n "$TARGET_USER" ] && [ "$(id -u)" = "0" ]; then
  chown "$TARGET_USER" "$DEST/house-land-tray.desktop" 2>/dev/null || true
fi
chmod 644 "$DEST/house-land-tray.desktop"
chmod +x "$ROOT/tools/tray/start-tray.sh" "$ROOT/tools/tray/tray.py" 2>/dev/null || true
echo "已安装托盘自启动：$DEST/house-land-tray.desktop"
echo "目标用户：${TARGET_USER:-$(whoami)}；下次登录自动出现（延迟 10 秒等桌面就绪）。"
echo "当前会话可立即运行：$ROOT/tools/tray/start-tray.sh"
