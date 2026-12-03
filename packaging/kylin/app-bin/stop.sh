#!/bin/bash
# 手动停止
set -e
systemctl stop house-land.service
systemctl stop mysql-house-land.service
echo "已停止。"
