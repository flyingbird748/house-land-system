# 飞牛 NAS（fnOS）部署指南 —— 房屋土地信息系统

本文讲清一件事：**把房屋土地信息系统（house-land-system，空库版，对外发布）部署到飞牛 NAS（fnOS）上，
通过 Docker Compose 一条命令拉起「应用 + 数据库」，开机自启、数据持久化**。

> 本指南针对对外发布的 `house-land-system`（端口 8789，空库，登录后自行录入数据）。
> 本地版 `estate-admin`（端口 8787，带真实业务数据）按约定**只在本地运行、不发布、不提交 GitHub**，
> 请勿部署到 NAS 或任何联网环境。

---

## 一、方案概述

| 项 | 说明 |
| --- | --- |
| 部署形态 | Docker Compose：一个 `app` 容器（Node 后端 + 单文件前端）+ 一个 `db` 容器（MariaDB 10.11） |
| 数据持久化 | 数据库在命名卷 `db_data`；上传的房产图片在 `./data/images` 挂载卷 |
| 访问地址 | `http://<飞牛NAS的局域网IP>:8789` |
| 默认账号 | `admin / admin123`，**首次登录后立即到「系统设置 → 用户管理」改密码** |
| 依赖 | 仅 `mysql2` 一个 npm 包；前端零依赖、单文件；没有任何 Windows 专属逻辑 |

仓库里已自带以下文件，直接用即可：

- `Dockerfile`：基于 `node:22-bookworm-slim`（多架构，飞牛 NAS 多为 x86_64），自动装依赖、构建前端、启动服务。
- `docker-compose.yml`：编排 app + db，含健康检查、环境变量、端口映射、数据卷。
- `entrypoint.sh`：容器启动入口，等待数据库就绪 → 幂等建库建表 → 启动服务。
- `.dockerignore`：构建镜像时排除 `node_modules` / `data` / `dist` 等。

---

## 二、准备工作

### 1. 安装 Docker（fnOS 应用中心）

飞牛 NAS 自带「Docker」应用（应用中心搜索安装）。装好后 fnOS 会提供：
- 图形界面「Docker / 容器 / 镜像」管理；
- 后台的 `docker` 与 `docker compose`（或 `docker-compose`）命令。

> 若命令行里 `docker compose` 提示不存在，改用 `docker-compose`（v1），本指南命令两版通用。

### 2. 开启 SSH（推荐，命令行部署最稳）

「系统设置 → 高级设置 → 终端（SSH）」开启，用终端工具（系统自带终端 / Termius 等）登录：

```bash
ssh admin@<飞牛NAS的IP>
# 密码即 fnOS 登录密码
```

### 3. 选一个持久存储目录

在 fnOS「文件」应用里新建一个共享文件夹（例如 `house-land`），记下它的真实路径，
后续把项目放到这里。常见路径形如：

- `/vol1/1000/admin/house-land`（admin 用户家目录下的共享）
- 或 `/vol1/@appshare/house-land`（共享文件夹根）

> ⚠️ 项目目录**不要含中文或空格**，避免 Docker 构建上下文出错。

---

## 三、获取项目文件

任选一种，把 `house-land-system` 整个项目放进上面选好的目录。

### 方式 A：从 GitHub 克隆（NAS 能联网时，最省事）

```bash
cd /vol1/1000/admin        # 换成你的真实目录
git clone https://github.com/flyingbird748/house-land-system.git
cd house-land-system
```

### 方式 B：从 Windows / 其他机器拷过去（断网环境）

在源机器上**先排除**这些再打包（它们与运行无关、且平台相关）：

| 不要带 | 要带 |
| --- | --- |
| `node_modules/`（含平台相关原生模块，必须重装） | `server/ web/ tools/ docs/ Dockerfile docker-compose.yml entrypoint.sh .dockerignore` |
| `data/`（运行时数据，容器会自建） | `package.json package-lock.json` |
| `dist/`（APK 打包产物） | |

通过 fnOS「文件」应用上传 / SMB 拷贝到前面选好的目录即可。

---

## 四、部署（推荐：SSH + Docker Compose）

### 1. 进入项目目录

```bash
cd /vol1/1000/admin/house-land-system   # 换成你的真实路径
```

### 2. （强烈建议）设置数据库密码

在同目录新建 `.env` 文件，写入两行（**务必改成复杂密码**）：

```bash
cat > .env <<'EOF'
DB_ROOT_PASSWORD=改成你的MariaDB的root强密码
DB_PASSWORD=改成你的应用专用账号hls的强密码
EOF
```

不写也行，compose 会用内置默认值；但**生产环境一定要改**，否则数据库裸奔。

### 3. 一键启动

```bash
docker compose up -d          # 首次会自动 build 镜像，稍等一两分钟
```

观察输出，看到 `house-land-app` 与 `house-land-db` 都 `Started` 即成功。查看日志：

```bash
docker compose logs -f app    # Ctrl+C 退出跟踪
```

看到类似下面说明正常：

```
[entrypoint] 数据库端口已开放
[entrypoint] 初始化数据库（第 1 次尝试）
数据库 house_land 就绪
建表完成：共执行 N 条语句
[entrypoint] 启动服务...
```

### 4. 验证

浏览器打开 `http://<飞牛NAS的IP>:8789`：

- 能打开登录页 → 服务正常；
- 用 `admin / admin123` 登录 → 进去后**立刻改密码**；
- 到「系统设置 → 地图服务」填入腾讯地图 / 天地图 Key（不填也能用，只是没有地图底图）。

命令行健康检查（可选）：

```bash
curl http://127.0.0.1:8789/api/health
```

---

## 五、部署（备选：fnOS 图形界面）

若你不想用命令行，也可用 fnOS 的 Docker 图形界面：

1. 先把 `docker-compose.yml`（和 `.env`，如有）通过「文件」应用传到 NAS 某个目录；
2. 打开 fnOS「Docker」应用：
   - 较新版有「项目 / Compose」入口，直接「导入」该目录下的 `docker-compose.yml` 即可；
   - 旧版若只有「镜像 + 容器」，则分两步：
     a. 先在「镜像」里手动 `pull` `mariadb:10.11`；
     b. 再用本项目 `Dockerfile` 构建应用镜像（或把 `docker-compose.yml` 的 `build: .` 改成已构建好的镜像名）；
     c. 用 compose 文件创建容器组。
3. 启动后访问 `http://<NAS的IP>:8789`。

> 图形界面的 Compose 支持因 fnOS 版本而异，**命令行方式（第四节）最稳、最可控**，推荐优先用。

---

## 六、数据持久化与备份

### 数据在哪

| 数据 | 位置 | 说明 |
| --- | --- | --- |
| 数据库（单位/资产/用户/日志/报告参数/地图Key） | 命名卷 `db_data` | 容器删了数据也在；`docker compose down` 不删卷 |
| 上传的房产图片 | `./data/images`（挂载到容器 `/app/data/images`） | 在宿主机项目目录，直接 cp 备份 |
| 系统运行配置（地图 Key 等） | 数据库 `settings` 表，随库走 | 不需要单独搬 |

### 备份

```bash
# 1. 数据库（进 db 容器用 mysqldump）
docker compose exec db sh -c 'mariadb-dump -uhls -p"$MARIADB_PASSWORD" house_land' > house_land-$(date +%F).sql

# 2. 图片（直接拷宿主机目录）
cp -r ./data/images /vol1/1000/admin/backup/house-land-images-$(date +%F)
```

恢复：把 `.sql` 导入 `db` 容器，图片目录拷回 `./data/images` 即可（与「系统设置」里的备份恢复功能二选一）。

---

## 七、升级 / 更新代码

代码有更新（GitHub 拉新或拷新文件）后，重新构建镜像：

```bash
cd /vol1/1000/admin/house-land-system
git pull            # 或拷入新文件覆盖
docker compose up -d --build     # 重建 app 镜像并重启，db 不动、数据不丢
```

---

## 八、常见问题

**1. 浏览器打不开页面？**
- 确认 NAS 防火墙/端口：fnOS 一般默认放行；若用了独立防火墙，放行 TCP 8789。
- 确认 app 容器在跑：`docker compose ps`，状态应为 `Up`；否则 `docker compose logs app` 看报错。

**2. 页面能开但接口报错 / 白屏？**
几乎都是数据库没连上。看日志 `docker compose logs app`：
- `无法连接数据库` → db 容器没起或密码不对（核对 `.env` 与 compose 里 `DB_PASSWORD`）。
- `数据表尚未创建` → `docker compose restart app` 让它重跑 `init-db`。

**3. 想改端口（如 8789 被占）？**
编辑 `docker-compose.yml` 里 `app.ports` 的左边端口：`"8890:8789"`，然后 `docker compose up -d`。

**4. 数据库想用 MySQL 8 而不是 MariaDB？**
把 `docker-compose.yml` 里 `db.image` 改成 `mysql:8.0`，并在 `db.command` 加
`--default-authentication-plugin=mysql_native_password`。本项目两者都支持。

**5. 系统盘空间小，想让数据库落到数据盘？**
把 compose 里 `db.volumes` 的 `db_data:/var/lib/mysql` 改成绑定挂载，例如
`- /vol1/1000/admin/house-land/db-data:/var/lib/mysql`，再 `docker compose up -d`。

**6. 操作日志时间慢 8 小时？**
容器已设 `TZ=Asia/Shanghai`。若仍不对，检查 fnOS 系统时区是否为上海，
并 `docker compose restart app`。不要改代码里的时间逻辑。

**7. 想让外网也能访问？**
在 fnOS 的「反向代理」或路由器做端口映射 + 域名/DDNS 即可。涉及公网暴露，请务必先改默认密码、并考虑加 HTTPS。

---

*本文对应的系统版本：house-land-system 1.2.1（MariaDB 化版本，2026-10）。
部署中遇到文档没覆盖的问题，以 `README.md` 与 `docs/` 下其他文档为准。*
