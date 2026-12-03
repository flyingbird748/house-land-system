@echo off
setlocal EnableDelayedExpansion
chcp 936 >nul
cd /d "%~dp0"
title 房产土地信息系统 一键升级

set "APP="
if not "%~1"=="" set "APP=%~1"
if defined APP goto :haveapp
if exist "%~dp0server\server.js" if exist "%~dp0web\index.html" set "APP=%~dp0"
if defined APP goto :haveapp

echo 请把本压缩包解压到系统安装目录，或把安装文件夹拖到本脚本上。
set /p "APP=请输入安装目录完整路径: "

:haveapp
set "APP=!APP:"=!"
if not exist "!APP!\server\server.js" (
  echo 错误：安装目录不正确，找不到 server\server.js
  pause
  exit /b 1
)
if not exist "%~dp0upgrade-files\server\server.js" (
  echo 错误：升级文件不完整，找不到 upgrade-files
  pause
  exit /b 1
)

echo.
echo 即将升级安装目录：!APP!
echo 升级会先停止服务、覆盖程序文件，然后重新启动。
set "YES="
set /p "YES=确认继续请输入 Y: "
if /i not "!YES!"=="Y" exit /b 0

echo.
set "BK="
set /p "BK=是否备份 data 目录？输入 Y 备份，直接回车跳过: "
if /i "!BK!"=="Y" (
  set "DS=%DATE:~0,4%%DATE:~5,2%%DATE:~8,2%"
  set "TS=%TIME:~0,2%%TIME:~3,2%"
  set "STAMP=!DS!-!TS!"
  set "STAMP=!STAMP: =0!"
  echo 正在备份 data 目录到 data-backup-!STAMP!
  if exist "!APP!\data" (
    robocopy "!APP!\data" "!APP!\data-backup-!STAMP!" /E /COPY:DAT /R:1 /W:1 /NFL /NDL /NJH /NJS /NC /NS >nul
  )
)

echo.
echo 正在停止服务...
if exist "!APP!\停止系统.bat" (
  call "!APP!\停止系统.bat"
) else if exist "!APP!\stop.bat" (
  call "!APP!\stop.bat"
)
timeout /t 2 >nul

echo 正在覆盖程序文件...
xcopy /E /Y /I /Q "%~dp0upgrade-files\*" "!APP!\" >nul
if errorlevel 2 (
  echo 错误：覆盖文件失败，请检查安装目录权限
  pause
  exit /b 1
)

echo 正在启动服务...
if exist "!APP!\启动系统.bat" (
  start "" /D "!APP!" "!APP!\启动系统.bat"
) else if exist "!APP!\start.bat" (
  start "" /D "!APP!" "!APP!\start.bat"
) else (
  echo 未找到启动脚本，请手工启动服务
)

echo.
echo 升级完成。请在浏览器按 Ctrl+F5 强制刷新。
pause
