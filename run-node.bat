@echo off 
cd /d "D:\AI\workbuddy\2026-10-11-14-34-09\house-land-system\" 
set "HOST=0.0.0.0" 
set "NODE_SKIP_PLATFORM_CHECK=1" 
"C:/Users/Rain_Drop/.workbuddy/binaries/node/versions/22.22.2-6/node.exe" server\server.js > server.log 2>&1 
