#!/bin/bash
# 房产土地信息系统 UOS 故障排查脚本（只读，不改动任何东西）
# 用法：sudo bash diagnose.sh    然后把屏幕输出全部发给技术支持
APP=/opt/house-land-system
NODE="$APP/runtime/node"

echo "============================================================"
echo " 房产土地信息系统 - 故障诊断（只读）"
echo "============================================================"

echo ""
echo "【1】服务状态"
systemctl status house-land.service --no-pager 2>&1 | head -12
echo "---- 数据库服务 ----"
systemctl status mysql-house-land.service --no-pager 2>&1 | head -10

echo ""
echo "【2】崩溃日志（最重要！请把这段完整发回）"
journalctl -u house-land.service -n 40 --no-pager 2>&1 | grep -vE "^-- Logs|^$" | tail -35

echo ""
echo "【3】数据库日志"
journalctl -u mysql-house-land.service -n 15 --no-pager 2>&1 | tail -15

echo ""
echo "【4】端口 8789 监听"
ss -ltnp 2>/dev/null | grep 8789 || echo "  未监听（服务没起来）"

echo ""
echo "【5】当前数据库配置（host 是关键）"
cat "$APP/data/dbconfig.json" 2>/dev/null || echo "  读不到 dbconfig.json"

echo ""
echo "【6】用 127.0.0.1 直连数据库测试（绕过主机名解析）"
"$NODE" -e "
const fs=require('fs');
const m=require('$APP/node_modules/mysql2/promise');
let c={};try{c=JSON.parse(fs.readFileSync('$APP/data/dbconfig.json','utf8'))}catch(e){console.log('  读配置失败',e.message);process.exit(0)}
function test(tag,host){return m.createConnection({host,port:c.port||3306,user:c.user||'root',password:c.password||'',database:c.database||'house_land',connectTimeout:3000})
 .then(async x=>{const [r]=await x.query('SELECT VERSION() v');console.log('  ['+tag+'] 连接正常:',r[0].v,'host='+host);await x.end()})
 .catch(e=>console.log('  ['+tag+'] 连接失败:',e.code,e.message))}
(async()=>{ if(c.host&&c.host!=='127.0.0.1') await test('配置的host',c.host); await test('127.0.0.1','127.0.0.1'); await test('localhost','localhost'); })();
" 2>&1

echo ""
echo "【7】手动前台启动（3秒，直接看崩溃原因）"
cd "$APP" && timeout 3 "$NODE" "$APP/server/server.js" 2>&1 | head -25
echo "  （超时退出属正常，重点看上面有无 Error/启动失败）"

echo ""
echo "【8】可用备份目录（回滚用）"
ls -d /opt/house-land-system.bak-* 2>/dev/null || echo "  未找到备份"

echo ""
echo "============================================================"
echo " 诊断结束。请把【2】【5】【6】【7】的输出发回技术支持。"
echo "============================================================"
