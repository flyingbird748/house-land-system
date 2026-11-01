# ============================================================
# 房屋土地信息系统 · Docker 镜像
# 纯 Node 后端（仅 mysql2 一个依赖）+ 单文件前端 + MariaDB
# 多架构：x86_64 / arm64 均可（飞牛 NAS 多为 x86_64）
# ============================================================
FROM node:22-bookworm-slim

WORKDIR /app

# 仅安装运行时依赖（mysql2 有预编译二进制，通常无需编译工具链）
COPY package.json package-lock.json* ./
RUN npm install --omit=dev --no-audit --no-fund || npm install --no-audit --no-fund

# 拷贝源码（.dockerignore 已排除 node_modules / data / dist / .git）
COPY . .

# 构建前端单文件产物（纯本地，不联网）
RUN node tools/build.js

# 运行时数据目录（图片通过卷挂载持久化）
RUN mkdir -p data/images

# 修正脚本行尾并赋予执行权限，确保 entrypoint 可被 sh 执行
RUN sed -i 's/\r$//' entrypoint.sh && chmod +x entrypoint.sh

ENV HOST=0.0.0.0 PORT=8789 NODE_ENV=production TZ=Asia/Shanghai
EXPOSE 8789

CMD ["sh", "./entrypoint.sh"]
