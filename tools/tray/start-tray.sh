#!/bin/bash
# 房产土地信息系统 —— 手动启动托盘（图形桌面环境中执行）
cd "$(dirname "$0")/../.." || exit 1
if [ -z "$DISPLAY" ] && [ -z "$WAYLAND_DISPLAY" ]; then
  echo "请在图形桌面环境中运行本脚本（当前没有 DISPLAY）。" >&2
  exit 1
fi
nohup python3 tools/tray/tray.py >/tmp/house-land-tray-start.log 2>&1 &
echo "托盘已启动。日志：/tmp/house-land-tray.log"
