# UOS (arm64) 离线一键安装包 · 使用说明

对应产物：`packaging/dist/house-land-system_1.4.12_arm64.deb`

## 一、适用环境

| 项      | 要求                                                                  |
| ------ | ------------------------------------------------------------------- |
| CPU 架构 | `aarch64`（飞腾 / 鲲鹏等），`uname -m` 应返回 `aarch64`                        |
| 系统     | 统信 UOS 桌面版 20 专业版（glibc 2.28 / Debian 10 基底）；其他 Debian 系 arm64 通常也可 |
| 网络     | **不需要联网、不需要 apt 源、不需要预装 Node 或 MySQL**                              |
| 权限     | root（`sudo`）                                                        |

## 二、包里已经带了什么

| 组件      | 版本                                 | 说明                                             |
| ------- | ---------------------------------- | ---------------------------------------------- |
| 应用      | 1.4.12                             | 纯 Node 后端 + 单文件前端                              |
| Node.js | 22.20.0 `linux-arm64`              | 内置运行时，装到 `/opt/house-land-system/runtime/node` |
| MySQL   | 8.0.41 `glibc2.17 aarch64 minimal` | 内置数据库，装到 `/opt/mysql-8.0.41`                   |
| 应用依赖    | mysql2 / xlsx                      | 纯 JS，无原生 `.node` 模块                            |

MySQL 自带 OpenSSL 3、protobuf 等私有库（`/opt/mysql-8.0.41/lib/private/`），通过 RPATH 加载，**不依赖系统 OpenSSL 版本**。系统只需提供 `libaio.so.1`、`libnuma.so.1`、`libstdc++.so.6` 与 glibc——UOS 20 专业版已具备。安装脚本不调用 MySQL 自带的 `mysql` 命令行客户端，因此也绕开了 `libtinfo.so.5` 缺失这个经典坑。

## 三、安装前检查（重要）

```bash
uname -m                      # 必须是 aarch64
ss -lntp | grep -E '3306|8789'
```

1. **3306 必须空闲**。若本机已有 MySQL/MariaDB 在运行，先停用它，否则安装脚本会**主动拒绝继续**（防止把本系统的表建进别人的库）。
2. 8789 端口空闲，供应用使用。
3. UOS 默认关闭「开发者模式」，未签名第三方 `.deb` 用图形安装器双击可能被拦截 → **请用命令行安装**。

## 四、安装

```bash
sudo dpkg -i house-land-system_1.4.12_arm64.deb
```

`postinst` 自动完成 8 步：校验架构与系统库 → 解压内置 MySQL → 建运行用户 → 准备目录权限 → `mysqld --initialize-insecure` 初始化（仅首次）→ 启动数据库并等待可连接 → 写 `dbconfig.json` 并跑 `init-db.js` 建库建表 → 注册启动两个 systemd 服务、打印访问地址。

全程离线，不访问网络、不调用 apt。

## 五、验证与访问

```bash
systemctl status mysql-house-land house-land
curl -I http://127.0.0.1:8789
```

浏览器打开 `http://127.0.0.1:8789`，默认账号 **admin / admin123**，首次登录请修改密码。

服务默认监听 `0.0.0.0:8789`，局域网其他电脑用 `http://<本机IP>:8789`。若被防火墙拦：

```bash
sudo firewall-cmd --add-port=8789/tcp --permanent && sudo firewall-cmd --reload
# 或 ufw
sudo ufw allow 8789/tcp
```



> 数据库只监听 `127.0.0.1:3306`，不对外暴露，这是刻意的。

## 六、数据与路径

| 内容         | 位置                                          |
| ---------- | ------------------------------------------- |
| 数据库文件      | `/var/lib/house-land-mysql/`                |
| 上传图片       | `/opt/house-land-system/data/images/`       |
| 应用数据库配置    | `/opt/house-land-system/data/dbconfig.json` |
| MySQL 配置   | `/etc/house-land/my.cnf`                    |
| MySQL 错误日志 | `/var/log/house-land-mysql/error.log`       |
| 应用日志       | `/var/log/house-land-system/server.log`     |

**备份请用系统内「系统设置 → 数据备份」导出 zip**（含数据库与图片），这是最省事且能完整恢复的方式。

## 七、升级 / 卸载

```bash
# 覆盖升级：datadir 已存在时跳过初始化，数据保留
sudo dpkg -i house-land-system_<新版本>_arm64.deb

# 卸载但保留数据（之后重装或升级可继续用）
sudo apt remove house-land-system

# 彻底清除：会删除数据库目录与内置 MySQL，务必先备份！
sudo apt purge house-land-system
```

手动启停：`house-land`（查看状态与地址）、`/opt/house-land-system/bin/start.sh`、`stop.sh`。

## 八、排错

```bash
journalctl -u mysql-house-land -xe        # 数据库启动失败
journalctl -u house-land -f               # 应用运行日志
tail -100 /var/log/house-land-mysql/error.log
```

| 现象                | 常见原因                                                       |
| ----------------- | ---------------------------------------------------------- |
| 安装时报「3306 端口已被占用」 | 本机已有 MySQL/MariaDB，停用后重装                                   |
| 数据库 60 秒不可连接      | 看 error.log；多为内存不足（`innodb_buffer_pool_size=256M`）或目录权限    |
| 应用起不来但数据库正常       | `journalctl -u house-land`；多为 `dbconfig.json` 或 schema 初始化 |
| 局域网访问不通           | 防火墙未放行 8789                                                |
| 时间差 8 小时          | `house-land.service` 已设 `TZ=Asia/Shanghai`，检查是否被改动         |

## 九、已知限制

- 本包是**首个 arm64 构建**，尚未在目标 UOS 真机上验证。安装若报错，请把 `dpkg -i` 的完整终端输出与 `journalctl -u mysql-house-land -u house-land` 的日志发回，据此修正后再出第二版。
- 未签名 `.deb` 在 UOS 图形安装器可能被拦，请用 `sudo dpkg -i`。
- 仅适用于 aarch64；x86_64 机器请用 Windows 安装包或 amd64 版。
