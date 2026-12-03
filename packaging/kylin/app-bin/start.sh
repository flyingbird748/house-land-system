#!/bin/bash
# 手动启动（等价于 systemctl start）
set -e
systemctl start mysql-house-land.service
systemctl start house-land.service
echo "已启动。访问 http://127.0.0.1:8789 （默认 admin / admin123）"
