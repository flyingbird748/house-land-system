@echo off
chcp 936 >nul
setlocal EnableExtensions EnableDelayedExpansion
cd /d "%~dp0"
if errorlevel 1 goto bad_dir
set "SCRIPT_DIR=%~dp0"
set "APP=house-land-system"
set "PORT=9001"
if exist "%SCRIPT_DIR%data\active-port.txt" for /f "usebackq delims=" %%p in ("%SCRIPT_DIR%data\active-port.txt") do set "PORT=%%p"
set "NO_PAUSE=0"
set "NO_BROWSER=0"
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"
if /i "%~1"=="--no-browser" set "NO_BROWSER=1"
if /i "%~2"=="--no-pause" set "NO_PAUSE=1"
if /i "%~2"=="--no-browser" set "NO_BROWSER=1"

echo.
echo ============================================================
echo   重启系统 - %APP%
echo   目录：%SCRIPT_DIR%
echo   端口：%PORT%
echo ============================================================
echo.

rem ---- Locate Node. Bundled Win7-safe runtime wins over a newer system Node. ----
set "NODE_SKIP_PLATFORM_CHECK=1"
set "NODE_EXE="
if exist "%SCRIPT_DIR%runtime\node.exe" set "NODE_EXE=%SCRIPT_DIR%runtime\node.exe"
if defined NODE_EXE goto node_ready
where node >nul 2>nul
if not errorlevel 1 set "NODE_EXE=node"
if defined NODE_EXE goto node_ready
if exist "C:/Users/Rain_Drop/.workbuddy/binaries/node/versions/22.22.2-6/node.exe" set "NODE_EXE=C:/Users/Rain_Drop/.workbuddy/binaries/node/versions/22.22.2-6/node.exe"
:node_ready
if not defined NODE_EXE goto no_node
echo [1/5] Node：%NODE_EXE%

rem ---- Stop ONLY the node process listening on this project port. ----
rem Never use taskkill /IM node.exe: the other project and the editor also run node.
echo [2/5] 停止端口 %PORT% 上的旧服务进程 ...
set "FOUND=0"
set "REFUSE=0"
set "OLD_PIDS="
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":%PORT%" ^| findstr "LISTENING"') do call :kill_one %%a
if "%REFUSE%"=="1" goto refuse
if "%FOUND%"=="0" goto no_old
echo   已停止旧进程：%OLD_PIDS%
set /a WAIT=0
:wait_stop
netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul
if errorlevel 1 goto stopped
set /a WAIT+=1
if !WAIT! gtr 15 goto stop_timeout
ping -n 2 127.0.0.1 >nul
goto wait_stop
:no_old
echo   端口 %PORT% 当前没有服务，直接启动新进程。
:stopped

rem ---- Force a fresh single-file frontend build. Stale page is not accepted. ----
echo [3/5] 强制重建前端页面 ...
if not exist "%SCRIPT_DIR%tools\build-with-port.js" goto no_builder
"%NODE_EXE%" "%SCRIPT_DIR%tools\build-with-port.js" %PORT% > "%SCRIPT_DIR%restart-build.log" 2>&1
if errorlevel 1 goto build_fail
echo   前端页面已重新生成。

rem ---- Reuse the proven startup script. WB_RESTART suppresses its browser and pause. ----
echo [4/5] 启动新服务进程 ...
set "WB_RESTART=1"
call "%SCRIPT_DIR%启动系统.bat" < nul
if errorlevel 1 goto start_fail

rem ---- Prove the new page and the new API are really live. ----
echo [5/5] 校验新设置页与新接口 ...
"%NODE_EXE%" "%SCRIPT_DIR%tools\restart-check.js" %PORT% "%OLD_PIDS%"
if errorlevel 1 goto check_fail

echo.
echo ============================================================
echo   重启完成：新设置页与新接口已生效
echo   地址：http://127.0.0.1:%PORT%/
echo   请在浏览器按 Ctrl+F5 强制刷新，避免旧页面缓存
echo ============================================================
if "%NO_BROWSER%"=="0" start "" "http://127.0.0.1:%PORT%/?_wbrestart=%RANDOM%%RANDOM%"
if "%NO_PAUSE%"=="0" pause >nul
endlocal
exit /b 0

:no_node
echo [错误] 找不到 Node.js，无法重建前端。请先安装 Node 16 以上版本。
goto fail_end
:bad_dir
echo [错误] 无法进入脚本所在目录。
goto fail_end
:no_builder
echo [错误] 缺少 tools\build-with-port.js，无法重建前端页面。
goto fail_end
:build_fail
echo [错误] 前端构建失败，已中止，不会带着旧页面启动。
echo 详细日志：%SCRIPT_DIR%restart-build.log
goto fail_end
:start_fail
echo [错误] 启动系统.bat 返回失败，请查看 server.log 与 initdb.log。
goto fail_end
:check_fail
echo [错误] 自检未通过，重启可能没有生效。
echo 排查日志：%SCRIPT_DIR%server.log
goto fail_end
:refuse
echo [错误] 端口 %PORT% 被非 Node 进程占用，为避免误杀已中止。
echo 请先用 netstat -ano 检查该端口的占用进程。
goto fail_end
:stop_timeout
echo [错误] 旧进程停止超时，端口 %PORT% 仍被占用。
goto fail_end
:fail_end
echo.
if "%NO_PAUSE%"=="0" pause >nul
endlocal
exit /b 1

:kill_one
set "TPID=%~1"
if "%TPID%"=="" goto :eof
if "%TPID%"=="0" goto :eof
tasklist /FI "PID eq %TPID%" /NH 2>nul | findstr /I "node.exe" >nul
if errorlevel 1 goto kill_refuse
echo   停止进程 PID %TPID%
taskkill /F /PID %TPID% >nul 2>nul
set "FOUND=1"
set "OLD_PIDS=!OLD_PIDS! %TPID%"
goto :eof
:kill_refuse
echo   [警告] 端口 %PORT% 被非 Node 进程占用，PID %TPID%，已跳过。
set "REFUSE=1"
goto :eof
