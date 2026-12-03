# 统信 UOS 部署指南 —— 房屋土地信息系统

本文讲清一件事：**把整套系统从 Windows 搬到统信 UOS（桌面版/服务器版均可）上运行**。
系统本身是纯 Node 后端 + MariaDB / MySQL 存储，没有任何 Windows 专属逻辑，迁移工作主要是
「装环境 → 拷代码 → 搬数据」三步。

> 本文同时适用于同源代码的两个项目，只有端口和库名不同：
>
> | 项目 | 端口 | 数据库 | 初始数据 | 默认账号 |
> | --- | --- | --- | --- | --- |
> | `house-land-system`（本文默认） | **8789** | `house_land` | 空库，自行录入 | `admin / admin123` |
> | `estate-admin` | **8787** | `estate_admin` | 55 条演示数据 + 演示账号 | `admin / admin123` |
>
> 两个项目可以在同一台 UOS 上同时运行（端口、库都不同），互不干扰。

---

## 一、迁移总览

| 步骤 | 内容 | 难度 |
| --- | --- | --- |
| 1 | 确认 UOS 架构与版本（决定下载哪个安装包） | 几分钟 |
| 2 | 安装 Node.js 18+ | 几分钟 |
| 3 | 安装 MariaDB（MySQL 8 亦可，两种都支持） | 十几分钟 |
| 4 | 拷贝项目代码到 UOS，`npm install`、建库建表 | 几分钟 |
| 5 | 从旧 Windows 机器导出数据（mysqldump + 图片目录）并导入 | 看数据量 |
| 6 | 启动、验证、配开机自启（systemd） | 几分钟 |

迁移前后**代码一行都不用改**。需要改的只有两个配置文件：
`data/dbconfig.json`（数据库连接）和系统设置里的地图 Key（跟着数据库走，不用手动搬）。

---

## 二、第一步：确认 UOS 环境

打开终端（启动器 → 终端），逐条执行：

```bash
# 1. CPU 架构 —— 决定下载哪个安装包
uname -m
#   x86_64      → 兆芯/海光/AMD64，下载 x64 / x86_64 版本
#   aarch64     → 飞腾/鲲鹏，下载 arm64 / aarch64 版本
#   loongarch64 → 龙芯，官方预编译包不全，见「常见问题」第 5 条

# 2. 系统版本
cat /etc/os-version 2>/dev/null || lsb_release -a

# 3. 确认有 sudo 权限（安装软件需要）
sudo -v

# 4. 确认时区（时间存库的约定依赖本地时区，见「时间校验」一节）
timedatectl
```

如果时区不是 `Asia/Shanghai`，先修正，否则操作日志会比真实时间差几个小时：

```bash
sudo timedatectl set-timezone Asia/Shanghai
sudo timedatectl set-ntp true      # 自动对时（有外网时）
```

---

## 三、第二步：安装 Node.js（18 及以上）

### 方式 A：官方二进制包（推荐，适配飞腾/鲲鹏，内网也能装）

```bash
cd /tmp
# 以 Node 22 LTS 为例；uname -m 是 x86_64 就把 arm64 换成 x64
wget https://npmmirror.com/mirrors/node/v22.20.0/node-v22.20.0-linux-arm64.tar.xz

sudo mkdir -p /usr/local/nodejs
sudo tar -xJf node-v22.20.0-linux-arm64.tar.xz -C /usr/local/nodejs --strip-components=1

# 加入 PATH（当前用户）
echo 'export PATH=/usr/local/nodejs/bin:$PATH' >> ~/.bashrc
source ~/.bashrc

node -v     # 应显示 v22.20.0
npm -v
```

### 方式 B：apt 安装（最省事，但版本可能偏旧）

```bash
sudo apt update
sudo apt install -y nodejs npm
node -v
```

> UOS 源里的 nodejs 常见为 16/18。**低于 18 请改用方式 A**
> （mysql2 与构建脚本都按 18+ 验证过；16 也能跑但不再建议）。

### 方式 C：NodeSource（版本最新，需要能访问外网）

```bash
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs
```

### 配 npm 镜像（内网/信创环境强烈建议）

```bash
npm config set registry https://registry.npmmirror.com
```

---

## 四、第三步：安装数据库（重点）

### 版本要求：MariaDB 10.6+ 或 MySQL 8.0+（两者都支持）

本系统**同时适配 MariaDB 与 MySQL 8**，UOS 的 apt 源里默认就是 MariaDB，直接装即可，
不必再折腾 MySQL 8。

唯一要注意的是排序规则：**不要用 `utf8mb4_0900_ai_ci`**——那是 MySQL 8 专属，
MariaDB 建表会直接报错。本项目的建表脚本已统一使用 `utf8mb4_unicode_ci`（两种数据库都支持）。

装完先核对版本：

```bash
mariadb --version    # MariaDB 10.6+ ✓（推荐）
mysql --version      # 看到 8.0.x 也可以，系统同样支持
```

### 方式 A：apt 安装（推荐，UOS 源自带 MariaDB）

```bash
sudo apt update
sudo apt install -y mariadb-server
sudo systemctl enable --now mariadb       # 开机自启并立即启动
sudo systemctl status mariadb             # 看到 active (running) 即可
```

> 如果 apt 源里 `mariadb-server` 装出来的是 MySQL 8，也没关系，继续往下走即可。

### 方式 B：MariaDB 官方二进制包（内网离线机器）

```bash
cd /tmp
# 从有网的机器下载后 U 盘拷贝；uname -m 看架构，下面以 x86_64 为例
wget https://mirrors.tuna.tsinghua.edu.cn/mariadb/mariadb-10.11.19/bintar-linux-systemd-x86_64/mariadb-10.11.19-linux-systemd-x86_64.tar.gz
sudo tar -xzf mariadb-10.11.19-linux-systemd-x86_64.tar.gz -C /usr/local
sudo ln -sfn /usr/local/mariadb-10.11.19-linux-systemd-x86_64 /usr/local/mariadb

# 建运行用户与数据目录
sudo groupadd mysql 2>/dev/null; sudo useradd -g mysql -s /sbin/nologin mysql 2>/dev/null
sudo mkdir -p /usr/local/mariadb/data /var/log/mysql && sudo chown -R mysql:mysql /usr/local/mariadb /var/log/mysql

# 配置文件（注意：排序规则用 utf8mb4_unicode_ci，不要用 0900_ai_ci）
sudo tee /etc/my.cnf >/dev/null <<'EOF'
[mysqld]
basedir=/usr/local/mariadb
datadir=/usr/local/mariadb/data
socket=/tmp/mysql.sock
port=3306
bind-address=0.0.0.0
character-set-server=utf8mb4
collation-server=utf8mb4_unicode_ci
default-time-zone=+08:00
max_connections=200
innodb_buffer_pool_size=512M

[client]
default-character-set=utf8mb4
EOF

# 初始化数据目录（MariaDB 用 mariadb-install-db，不是 mysqld --initialize）
sudo /usr/local/mariadb/scripts/mariadb-install-db --defaults-file=/etc/my.cnf --user=mysql
sudo /usr/local/mariadb/bin/mariadbd --defaults-file=/etc/my.cnf --user=mysql &
```

> 二进制方式适合**内网离线**机器：把 tar.gz 用 U 盘拷过去即可。

### 方式 C：Docker（机器上已有 Docker 时最省事）

```bash
sudo docker run -d --name mariadb --restart=always -p 3306:3306 \
  -e MARIADB_ROOT_PASSWORD=yourpass \
  -v /data/mariadb/data:/var/lib/mysql \
  mariadb:10.11 --character-set-server=utf8mb4 --collation-server=utf8mb4_unicode_ci
```

### 建库与专用账号（三种方式装完都要做）

Debian 系（UOS）装的数据库，root 默认走 `unix_socket` / `auth_socket` 认证——只能
`sudo mariadb` 本地登录，**用空密码从程序里连会报「账号或密码错误」**。所以给系统建一个专用账号：

```bash
sudo mariadb     # 或 sudo mysql，免密进入（root 走系统认证）
```

```sql
CREATE DATABASE IF NOT EXISTS house_land
  DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER IF NOT EXISTS 'hls'@'%' IDENTIFIED BY '改成足够复杂的密码';
GRANT ALL PRIVILEGES ON house_land.* TO 'hls'@'%';
FLUSH PRIVILEGES;
```

### 从原来的 MySQL 8 迁到 MariaDB

```bash
# 1. 老机器导出
mysqldump -uroot -p --single-transaction --databases house_land > dump.sql

# 2. 排序规则换成 MariaDB 认识的那套
sed -i 's/utf8mb4_0900_ai_ci/utf8mb4_unicode_ci/g' dump.sql

# 3. 新机器导入
mariadb -uroot -p < dump.sql
```

> `assets.polygon`（地图轮廓）在 MariaDB 里是 LONGTEXT，服务端读取时会自动解析成数组，
> 地图轮廓显示与 MySQL 8 完全一致，不需要额外处理。

> `estate-admin` 项目把两条 SQL 里的 `house_land` 换成 `estate_admin`。
> 只想让本机访问，可以把 `'hls'@'%'` 写成 `'hls'@'localhost'`。

---

## 五、第四步：拷贝代码并初始化

### 1. 拷贝项目目录

```bash
# 方式一：U 盘/共享目录拷贝（Windows 上打包时注意排除 node_modules）
# 方式二：能访问外网时直接克隆
sudo mkdir -p /opt/house-land-system
# 拷贝完成后，把目录属主改成当前用户（后面 npm install、写图片都要用）
sudo chown -R $USER:$USER /opt/house-land-system
cd /opt/house-land-system
chmod +x 启动系统.sh
```

拷贝时注意：

| 要带的 | 不要带的 |
| --- | --- |
| `server/ web/ tools/ package.json 启动系统.sh` | `node_modules/`（Windows 装的不能在 Linux 用，mysql2 含原生模块，与平台绑定） |
| `data/images/`（已上传的房产图片） | `data/db.json`（旧版 JSON 数据，已完成 MySQL 化，不需要） |
| `data/dbconfig.json`（当模板参考，密码要改） | `data/server.key`（签名盐值已改存数据库 settings 表） |
| `docs/` | `dist/android/`（APK 与 UOS 桌面运行无关；手机端另见第八节） |

> 仓库里的 `server/node.exe` 是 Windows 专用 Node 二进制，UOS 上用不到，留着无害。

### 2. 改数据库连接配置

编辑 `data/dbconfig.json`：

```json
{
  "host": "127.0.0.1",
  "port": 3306,
  "user": "hls",
  "password": "改成足够复杂的密码",
  "database": "house_land",
  "charset": "utf8mb4",
  "connectionLimit": 20
}
```

> `connectionLimit` 是 Node 服务的数据库连接池大小，默认 20；并发用户较多（50 人以上）
> 或同时有导入 / 导出任务时可适当调大，注意不要超过数据库 `max_connections`（默认 151）。
> 也可以用环境变量覆盖：`DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME`。
> 数据库不在本机（比如跑在局域网服务器上）时，把 `host` 改成那台机器的 IP。

### 3. 装依赖、建库建表

```bash
cd /opt/house-land-system
npm install        # 只装一个 mysql2；arm64 有预编译二进制，一般不需要编译工具
npm run db:init    # 建库建表（幂等，反复执行没事；只建结构不写业务数据）
```

**完全离线的内网机器**，在有网的同架构 Linux 上先下好安装包再拷过来：

```bash
# 有网机器上：
mkdir -p /tmp/hls-offline && cd /tmp/hls-offline
npm pack mysql2          # 得到 mysql2-3.x.x.tgz

# UOS 上（把 tgz 拷过去）：
npm install ./mysql2-3.x.x.tgz
```

---

## 六、第五步：把 Windows 上的数据搬过来

### 1. Windows 旧机器上导出

```bat
cd C:\Users\Rain_Drop\mysql\8.0.28\bin
mysqldump -uroot --default-character-set=utf8mb4 --single-transaction house_land > D:\uos-migrate\house_land.sql
```

同时把图片目录整个拷出来（库里只存图片元信息，文件在磁盘上）：

```text
D:\AI\workbuddy\2026-10-11-14-34-09\house-land-system\data\images\
```

> 之前已在 Windows 上跑过 `node tools/fix-datetime.js` 修正过历史时间，
> 导出的数据时区已经是对的，UOS 侧不用再修。

### 2. UOS 上导入

```bash
# 导入数据库
mysql -uhls -p house_land < /路径/house_land.sql

# 校验行数
mysql -uhls -p -e "SELECT COUNT(*) AS 资产数 FROM house_land.assets; \
                    SELECT COUNT(*) AS 用户数 FROM house_land.users; \
                    SELECT COUNT(*) AS 日志数 FROM house_land.logs;"

# 图片放回去
cp -r /路径/images /opt/house-land-system/data/
```

行数与 Windows 侧对得上（`estate-admin` 是 55 条资产），就说明搬全了。

---

## 七、第六步：启动与验证

### 日常启动（一键脚本）

```bash
cd /opt/house-land-system
./启动系统.sh
```

脚本会自动做和 Windows 版 `启动系统.bat` 一样的事：找 Node → 补 `dbconfig.json` →
装 `mysql2` → 检查数据库（没起就 `systemctl` 拉起）→ 首次运行建库建表 →
构建前端产物 → 启动服务并打开浏览器。**停止服务按 `Ctrl+C`**。

### 手动启动（调试用）

```bash
node server/server.js          # 默认 http://127.0.0.1:8789
HOST=0.0.0.0 node server/server.js   # 允许局域网/手机访问
```

### 开机自启（systemd，推荐生产用）

Windows 版因为本机没有管理员权限做不了服务注册，UOS 上有 sudo 就可以：

```bash
sudo tee /etc/systemd/system/house-land.service >/dev/null <<'EOF'
[Unit]
Description=房屋土地信息系统 (house-land-system)
After=network-online.target mysql.service
Wants=network-online.target

[Service]
Type=simple
User=改成你的用户名
WorkingDirectory=/opt/house-land-system
Environment=NODE_ENV=production
Environment=HOST=0.0.0.0
Environment=PORT=8789
ExecStart=/usr/local/nodejs/bin/node server/server.js
Restart=always
RestartSec=3
StandardOutput=append:/opt/house-land-system/data/server.log
StandardError=append:/opt/house-land-system/data/server.log

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now house-land     # 开机自启 + 立即启动
sudo systemctl status house-land
```

> Node 是用 apt 装的话，`ExecStart` 改成 `/usr/bin/node`。
> `HOST=0.0.0.0` 表示监听所有网卡；只给本机用就删掉这行（默认 127.0.0.1）。

### 验收自检

```bash
# 1. 服务与数据库连通
curl http://127.0.0.1:8789/api/health

# 2. 端到端自检（登录/单位/用户/资产/筛选排序分页/统计/报告/图片/日志/设置，51 项）
node tools/mysql-smoke.js

# 3. 时间正确性验收（操作日志时间应与本机一致，7 项）
node tools/time-check.js
```

然后浏览器打开 <http://127.0.0.1:8789>，用 `admin / admin123` 登录，
**立刻到「系统设置 → 用户管理」修改默认密码**。

### 时间校验（重要）

整套系统的时间约定是「数据库存服务器本地时间」。UOS 上确认：

```bash
date                       # 应与墙上时间一致
timedatectl                # Time zone 应为 Asia/Shanghai
node -e "console.log(new Date().toString())"
```

再跑 `node tools/time-check.js`，7 项全过即没问题。
若日志时间差了一个时区，先查 `timedatectl`，不要改代码。

---

## 八、局域网与手机访问

### 局域网访问

```bash
HOST=0.0.0.0 node server/server.js     # 或 systemd 单元里加 Environment=HOST=0.0.0.0
ss -ltnp | grep 8789                   # 确认在监听 0.0.0.0:8789
```

UOS 防火墙放行端口（图形界面：**安全中心 → 防火墙 → 添加端口 8789**；命令行二选一，看装了哪个）：

```bash
sudo ufw allow 8789/tcp                                    # 装了 ufw
sudo firewall-cmd --permanent --add-port=8789/tcp && sudo firewall-cmd --reload   # 装了 firewalld
```

之后内网其他电脑用 `http://<UOS的IP>:8789` 访问。

### 手机 APP（可选）

手机上的 APK 内部同样跑着一个 Node 服务，连的是**打包时写进 APK 的数据库地址**。
要在 UOS 上用手机访问，需要：

1. 把 `data/dbconfig.json` 的 `host` 从 `127.0.0.1` 改成 **UOS 的内网 IP**；
2. 重新打包：`npm run build:apk`（需要 JDK 17 + Android SDK，详见 `docs/Android打包说明.md`）；
3. 安装 APK，手机与 UOS 在同一内网。

不打包也能用：手机浏览器直接打开 `http://<UOS的IP>:8789` 即可（前端是单文件页面，触屏可用）。

---

## 九、常见问题（FAQ）

**1. 装出来的是 MariaDB，能用吗？**
能用。`mariadb --version` 显示 `Distrib 10.x-MariaDB` 即 MariaDB，本系统**原生支持 MariaDB 10.6+**，
直接用即可，不必换回 MySQL 8。只有在一种情况下会报错：库/表用了 `utf8mb4_0900_ai_ci` 排序规则
（MySQL 8 专属）。本项目的建表脚本已统一为 `utf8mb4_unicode_ci`；若你是从旧版 MySQL 8 导出的 SQL，
按第四章「从原来的 MySQL 8 迁到 MariaDB」替换排序规则即可。

**2. 启动报「数据库账号或密码错误」，但密码肯定没错？**
Debian 系 apt 装的 MariaDB / MySQL，root 默认 `unix_socket` / `auth_socket` 插件，
只允许 `sudo mariadb` 本地登录。按第四章末尾建一个专用账号（`hls`），
把 `dbconfig.json` 的 `user` 改成它。

**3. 启动报「数据库 xxx 不存在」或「数据表尚未创建」？**
没跑过建库脚本：`npm run db:init`。

**4. `npm install` 失败 / 特别慢？**
先配镜像 `npm config set registry https://registry.npmmirror.com`；
仍失败且报编译错误（缺 python/make/g++）时：`sudo apt install -y build-essential python3`
（正常情况 mysql2 有预编译二进制，不需要这些）。

**5. 龙芯（loongarch64）怎么办？**
Node 官方与 MySQL 官方对该架构的预编译包不全，最省事的方案是选用
x86_64（兆芯/海光）或 aarch64（飞腾/鲲鹏）版本的 UOS；必须在龙芯上跑时，
Node 需自行编译，MySQL 可用 Docker（loongarch 镜像）或选择达梦/金仓等国产库
（需改 `server/lib/repo.js` 的 SQL，超出本文范围）。

**6. 端口被占用（`EADDRINUSE`）？**
`ss -ltnp | grep 8789` 看谁占了；换端口：`PORT=8890 node server/server.js`。

**7. 操作日志时间比真实时间慢几小时？**
UOS 时区不是 `Asia/Shanghai`：`sudo timedatectl set-timezone Asia/Shanghai`，
然后重启服务。不要改代码里的时间逻辑（约定见 `README.md`「时间是怎么存的」）。

**8. 页面能打开但接口报错/白屏？**
服务没真正起来：`sudo systemctl status house-land` 或看 `data/server.log`；
常见原因是数据库没连上（回到第 2、3 条）。

**9. 地图不显示？**
到「系统设置 → 地图服务」填腾讯地图/天地图的 Key（不填也能用，只是没有地图底图）。
UOS 自带浏览器是 Chromium 内核，腾讯地图 JS API 可正常渲染。

**10. 从 Windows 直接拷 `node_modules` 过来为什么报错？**
mysql2 含平台相关的原生模块，Windows 的二进制在 Linux 跑不了，
必须在 UOS 上重新 `npm install`（或用第五章的离线 tgz）。

---

## 十、备份（UOS 侧）

```bash
# 1. 数据库（crontab -e 加入，每天凌晨 2 点）
0 2 * * * /usr/bin/mysqldump -uhls -p'改成足够复杂的密码' house_land | gzip > /data/backup/house-land-$(date +\%F).sql.gz

# 2. 图片目录（随数据库一起备份）
rsync -a /opt/house-land-system/data/images/ /data/backup/house-land-images/
```

恢复：`mysql -uhls -p house_land < backup.sql`，图片目录拷回 `data/images/` 即可。

---

*本文对应的系统版本：MySQL 化改造后的 house-land-system / estate-admin（2026-10）。
部署中遇到文档没覆盖的问题，以 `README.md` 与 `docs/` 下其他文档为准。*
