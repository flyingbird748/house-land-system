#!/bin/bash
# Linux / UOS 原生构建脚本（无需 cygpath）；Windows / Git Bash 请用 build-deb.sh
# 用法：cd packaging/deb && ./debuild-deb.sh
# 产物：../dist/house-land-system_1.4.12_arm64.deb
set -e
HERE=$(cd "$(dirname "$0")" && pwd)
cd "$HERE"
PYTHON=${PYTHON:-python3}
VER=1.4.12
ARCH=arm64
OUT="$HERE/../dist/house-land-system_${VER}_${ARCH}.deb"
STAGE=$HERE/stage-linux
APP=$STAGE/opt/house-land-system

for f in vendor/node-arm64.tar.xz vendor/mysql-arm64.tar.gz; do
  [ -f "$f" ] || { echo "缺少 vendor 依赖：$f" >&2; exit 1; }
done

rm -rf "$STAGE"
mkdir -p "$APP" "$APP/runtime" "$APP/vendor" "$APP/bin" \
  "$STAGE/etc/house-land" "$STAGE/usr/lib/systemd/system" "$STAGE/usr/bin"

# 1) 应用本体
cp -r ../../server "$APP/server"
rm -f "$APP/server/node.exe"
mkdir -p "$APP/web"
cp ../../web/index.html "$APP/web/index.html"
cp -r ../../tools "$APP/tools"
cp ../../package.json "$APP/package.json"
cp -r ../../node_modules "$APP/node_modules"
mkdir -p "$APP/data/images"

# 2) Node 22 arm64 运行时
"$PYTHON" -c "
import tarfile
t=tarfile.open(r'$HERE/vendor/node-arm64.tar.xz')
m=[x for x in t.getmembers() if x.name.endswith('/bin/node')][0]
open(r'$APP/runtime/node','wb').write(t.extractfile(m).read())
"
chmod 755 "$APP/runtime/node"

# 3) MySQL 8.0.41 arm64 离线包（保持 bin/ 与 lib/private/ 结构）
cp "$HERE/vendor/mysql-arm64.tar.gz" "$APP/vendor/mysql-arm64.tar.gz"

# 4) 配置、服务单元、脚本
cp files/mysql.my.cnf "$STAGE/etc/house-land/my.cnf"
cp files/house-land.service "$STAGE/usr/lib/systemd/system/house-land.service"
cp files/mysql-house-land.service "$STAGE/usr/lib/systemd/system/mysql-house-land.service"
cp files/bin/start.sh "$APP/bin/start.sh"
cp files/bin/stop.sh "$APP/bin/stop.sh"
cp files/usr/bin/house-land "$STAGE/usr/bin/house-land"
chmod 755 "$APP/bin/start.sh" "$APP/bin/stop.sh" "$STAGE/usr/bin/house-land"

# 5) 打包
mkdir -p "$HERE/../dist"
"$PYTHON" build_deb.py "$STAGE" "$OUT" "$HERE/debian"
echo "[build] 完成：$OUT"
ls -lh "$OUT"
