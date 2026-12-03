#!/bin/bash
# 构建麒麟 V10 arm64 全离线安装包（tar.gz + install.sh）
# 用法：cd packaging/kylin && ./build-kylin.sh
# 产物：../dist/house-land-system-1.4.13-kylin-arm64-offline.tar.gz
# 前置：../deb/vendor/node-arm64.tar.xz 与 mysql-arm64.tar.gz 已就位。
# 说明：Windows / Git Bash 下 Python 不认 /d/... 路径，抽 node 时用 cygpath -w 转换。
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE"
PYTHON=${PYTHON:-python3}
ROOT=$(cd "$HERE/../.." && pwd)

VER=1.4.13
PKG=house-land-system-${VER}-kylin-arm64-offline
OUT="$HERE/../dist/${PKG}.tar.gz"
STAMP=$(date +%Y%m%d%H%M%S)
STAGE="$HERE/stage-$STAMP"
APPDIR="$STAGE/$PKG"

for f in "$HERE/../deb/vendor/node-arm64.tar.xz" "$HERE/../deb/vendor/mysql-arm64.tar.gz"; do
  [ -f "$f" ] || { echo "缺少 vendor 依赖：$f" >&2; exit 1; }
done

echo "[build] 暂存目录 $STAGE"
mkdir -p "$APPDIR/app/runtime" "$APPDIR/app/vendor" "$APPDIR/app/bin" \
         "$APPDIR/app/data/images" "$APPDIR/systemd" "$APPDIR/config" "$APPDIR/bin"

# 1) 应用本体（server / web / tools / node_modules / package.json）
cp -r "$ROOT/server" "$APPDIR/app/server"
rm -f "$APPDIR/app/server/node.exe" "$APPDIR/app/server/server.js.bak"
mkdir -p "$APPDIR/app/web"
cp "$ROOT/web/index.html" "$APPDIR/app/web/index.html"
cp -r "$ROOT/tools" "$APPDIR/app/tools"
# 服务器版无桌面，剔除托盘相关文件（保留 Symfony 式目录树整洁）
rm -rf "$APPDIR/app/tools/tray"
find "$APPDIR/app/tools" -maxdepth 1 -iname '*tray*' -exec rm -rf {} + 2>/dev/null || true
cp "$ROOT/package.json" "$APPDIR/app/package.json"
cp -r "$ROOT/node_modules" "$APPDIR/app/node_modules"
# 麒麟专用的数据库初始化脚本覆盖进 tools（走 node+mysql2，绕开 mysql CLI）
cp "$HERE/files/init-db-kylin.js" "$APPDIR/app/tools/init-db-kylin.js"

# 2) Node 22 arm64 运行时
NODE_TAR="$HERE/../deb/vendor/node-arm64.tar.xz"
NODE_DST="$APPDIR/app/runtime/node"
if command -v cygpath >/dev/null 2>&1; then
  NODE_TAR_W=$(cygpath -w "$NODE_TAR")
  NODE_DST_W=$(cygpath -w "$NODE_DST")
else
  NODE_TAR_W="$NODE_TAR"
  NODE_DST_W="$NODE_DST"
fi
"$PYTHON" -c "
import tarfile, os
t=tarfile.open(r'''$NODE_TAR_W''')
m=[x for x in t.getmembers() if x.name.endswith('/bin/node')][0]
data=t.extractfile(m).read()
os.makedirs(os.path.dirname(r'''$NODE_DST_W'''), exist_ok=True)
open(r'''$NODE_DST_W''','wb').write(data)
print('[build] node bytes:', len(data))
"
chmod 755 "$NODE_DST"

# 3) MySQL 8.0.41 arm64 离线包（install.sh 解压，保持 bin/ 与 lib/private/ 结构）
cp "$HERE/../deb/vendor/mysql-arm64.tar.gz" "$APPDIR/app/vendor/mysql-arm64.tar.gz"

# 4) 麒麟专属脚本与配置
cp "$HERE/files/install.sh" "$APPDIR/install.sh"
cp "$HERE/files/uninstall.sh" "$APPDIR/uninstall.sh"
cp "$HERE/files/安装说明.txt" "$APPDIR/安装说明.txt"
cp "$HERE/files/systemd/house-land.service" "$APPDIR/systemd/house-land.service"
cp "$HERE/files/systemd/mysql-house-land.service" "$APPDIR/systemd/mysql-house-land.service"
cp "$HERE/files/config/my.cnf" "$APPDIR/config/my.cnf"
cp "$HERE/files/bin/house-land" "$APPDIR/bin/house-land"
cp "$HERE/app-bin/start.sh" "$APPDIR/app/bin/start.sh"
cp "$HERE/app-bin/stop.sh" "$APPDIR/app/bin/stop.sh"
chmod 755 "$APPDIR/install.sh" "$APPDIR/uninstall.sh" "$APPDIR/bin/house-land" \
         "$APPDIR/app/bin/start.sh" "$APPDIR/app/bin/stop.sh"

# 5) 打包 tar.gz
mkdir -p "$HERE/../dist"
tar -czf "$OUT" -C "$STAGE" "$PKG"
echo "[build] 完成：$OUT"
ls -lh "$OUT"

# 6) 清理暂存
rm -rf "$STAGE"
echo "[build] 已清理暂存目录"
