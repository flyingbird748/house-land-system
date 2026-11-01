#!/bin/sh
# ============================================================
# 容器启动入口：等待数据库 → 幂等建库建表 → 启动服务
# 用 sh 调用（不经 shebang），避免 Windows CRLF 干扰
# ============================================================
set -e

DB_HOST_VAL="${DB_HOST:-db}"
DB_PORT_VAL="${DB_PORT:-3306}"

echo "[entrypoint] 等待数据库 ${DB_HOST_VAL}:${DB_PORT_VAL} 端口开放..."
i=0
while [ "$i" -lt 60 ]; do
  if node -e "require('net').connect(${DB_PORT_VAL},'${DB_HOST_VAL}').on('connect',function(){process.exit(0)}).on('error',function(){process.exit(1)})" 2>/dev/null; then
    echo "[entrypoint] 数据库端口已开放"
    break
  fi
  i=$((i + 1))
  sleep 1
done

# init-db.js 是幂等的：库/表存在则跳过，不存在则创建
for a in $(seq 1 30); do
  echo "[entrypoint] 初始化数据库（第 ${a} 次尝试）"
  if node tools/init-db.js; then
    echo "[entrypoint] 数据库初始化完成"
    break
  fi
  sleep 3
done

echo "[entrypoint] 启动服务..."
exec node server/server.js
