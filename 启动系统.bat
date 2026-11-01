@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"

rem ============================================================
rem  house-land-system startup (port 9001)
rem  Windows reserves ports 8700-8799, so non-admin cannot bind
rem  8789. We use 9001 instead. The frontend default port is baked
rem  into web/index.html at build time; 01-core.js stays at 8789.
rem  MariaDB and Node are launched hidden (no visible window) and
rem  fully detached, so they keep running after this window closes.
rem  This window waits for a key press before closing.
rem ============================================================

set "APP=house-land-system"
set "PORT=9001"
set "DBNAME=house_land"

rem ---- Node (prefer bundled runtime, then system, then known path) ----
set "NODE_EXE=node"
where node >nul 2>nul
if errorlevel 1 (
  if exist "%~dp0runtime\node.exe" (
    set "NODE_EXE=%~dp0runtime\node.exe"
  ) else if exist "C:/Users/Rain_Drop/.workbuddy/binaries/node/versions/22.22.2-6/node.exe" (
    set "NODE_EXE=C:/Users/Rain_Drop/.workbuddy/binaries/node/versions/22.22.2-6/node.exe"
  ) else (
    echo [ERROR] Node.js not found. Install Node 18+ or set NODE_EXE.
    pause
    exit /b 1
  )
)

rem ---- dbconfig fallback ----
if not exist "data\dbconfig.json" (
  if not exist "data" mkdir "data"
  (
    echo {
    echo   "host": "127.0.0.1",
    echo   "port": 3306,
    echo   "user": "root",
    echo   "password": "",
    echo   "database": "%DBNAME%",
    echo   "charset": "utf8mb4",
    echo   "connectionLimit": 10
    echo }
  ) > "data\dbconfig.json"
)

rem ---- mysql2 dependency ----
if not exist "node_modules\mysql2" (
  echo [%APP%] Installing dependency mysql2...
  call npm install --no-audit --no-fund
  if errorlevel 1 ( echo [%APP%] npm install failed. & pause & exit /b 1 )
)

rem ---- MariaDB: prefer bundled, otherwise local install ----
set "MYSQL_PORT=3306"
set "MYSQL_HOME=%~dp0runtime\mariadb"
set "USE_BUNDLE=0"
if exist "%MYSQL_HOME%\bin\mariadbd.exe" ( set "USE_BUNDLE=1" )
if "%USE_BUNDLE%"=="1" (
  set "MYSQL_DATADIR=%MYSQL_HOME%\data"
  set "MYSQL_INI=%MYSQL_HOME%\my.ini"
) else (
  set "MYSQL_HOME=C:/Users/Rain_Drop/mariadb/10.11.19/mariadb-10.11.19-winx64"
  set "MYSQL_INI=C:/Users/Rain_Drop/mariadb/data/my.ini"
)

rem Reuse if 3306 is already listening.
netstat -ano | findstr ":%MYSQL_PORT%" | findstr "LISTENING" >nul
if not errorlevel 1 goto mysql_ready

if "%USE_BUNDLE%"=="1" (
  if not exist "!MYSQL_DATADIR!\mysql" (
    if not exist "!MYSQL_DATADIR!" mkdir "!MYSQL_DATADIR!"
    echo [%APP%] Initializing MariaDB data directory (first run, please wait)...
    "!MYSQL_HOME!\bin\mariadb-install-db.exe" --datadir="!MYSQL_DATADIR!" > initdb-maria.log 2>&1
    if errorlevel 1 ( echo [%APP%] MariaDB data init failed. See initdb-maria.log & pause & exit /b 1 )
  )
  if not exist "!MYSQL_INI!" (
    (
      echo [mysqld]
      echo port=%MYSQL_PORT%
      echo datadir=!MYSQL_DATADIR!
      echo character-set-server=utf8mb4
      echo collation-server=utf8mb4_unicode_ci
      echo [client]
      echo port=%MYSQL_PORT%
      echo default-character-set=utf8mb4
    ) > "!MYSQL_INI!"
  )
)

if not exist "%MYSQL_HOME%\bin\mariadbd.exe" (
  echo [%APP%] MariaDB not found at %MYSQL_HOME%\bin\mariadbd.exe
  pause
  exit /b 1
)
echo [%APP%] Starting MariaDB...
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath '%MYSQL_HOME%\bin\mariadbd.exe' -ArgumentList '--defaults-file=%MYSQL_INI%' -WindowStyle Hidden" 2>nul
if errorlevel 1 ( start "" /MIN "%MYSQL_HOME%\bin\mariadbd.exe" --defaults-file=%MYSQL_INI% )
set /a TRY=0
:wait_mysql
set /a TRY+=1
if !TRY! gtr 90 (
  echo [%APP%] MariaDB start timed out. See %MYSQL_HOME%\data\mariadbd.err
  pause
  exit /b 1
)
ping -n 2 127.0.0.1 >nul
netstat -ano | findstr ":%MYSQL_PORT%" | findstr "LISTENING" >nul
if errorlevel 1 goto wait_mysql
echo [%APP%] MariaDB is ready.
:mysql_ready

rem ---- ensure database schema (idempotent) ----
echo [%APP%] Ensuring database schema...
"%NODE_EXE%" tools\init-db.js > initdb.log 2>&1
if errorlevel 1 ( echo [%APP%] init-db warning, see initdb.log )

rem ---- already serving on this port? ----
netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul
if not errorlevel 1 (
  echo [%APP%] Port %PORT% already listening, skip start.
  goto open
)

rem ---- build frontend with the target port baked in ----
echo [%APP%] Building frontend for port %PORT%...
"%NODE_EXE%" tools\build-with-port.js %PORT%
if errorlevel 1 ( echo [%APP%] Frontend build failed. & pause & exit /b 1 )

rem ---- start node hidden (no visible window) ----
echo [%APP%] Starting server on port %PORT%...
set "HOST=127.0.0.1"
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath '%NODE_EXE%' -ArgumentList 'server\server.js' -WorkingDirectory '%CD%' -WindowStyle Hidden -RedirectStandardOutput 'server.log' -RedirectStandardError 'server.err'" 2>nul
if errorlevel 1 ( start "" /MIN "%NODE_EXE%" server\server.js )
set /a TRY=0
:wait_web
set /a TRY+=1
if !TRY! gtr 60 (
  echo [%APP%] Server start timed out. See server.log
  pause
  exit /b 1
)
ping -n 2 127.0.0.1 >nul
netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul
if errorlevel 1 goto wait_web
echo [%APP%] Server ready: http://127.0.0.1:%PORT%/

:open
start "" http://127.0.0.1:%PORT%/
echo.
echo ============================================================
echo  %APP% started. Services are running in the background.
echo  URL: http://127.0.0.1:%PORT%/
echo  The browser has been opened.
echo  Press any key to close this window; services keep running.
echo ============================================================
pause >nul
endlocal
exit /b 0
