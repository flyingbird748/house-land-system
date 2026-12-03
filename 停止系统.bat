@echo off
setlocal
set "PORT=9001"
if exist "%~dp0data\active-port.txt" for /f "usebackq delims=" %%p in ("%~dp0data\active-port.txt") do set "PORT=%%p"
echo Stopping house-land-system on port %PORT%...
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":%PORT%" ^| findstr "LISTENING"') do (
  taskkill /f /pid %%a >nul 2>nul
)
echo Stopping bundled database server (MySQL / MariaDB)...
taskkill /f /im mysqld.exe >nul 2>nul
taskkill /f /im mariadbd.exe >nul 2>nul
echo Done.
endlocal
