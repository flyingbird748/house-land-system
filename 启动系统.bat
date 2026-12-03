@echo off
setlocal EnableDelayedExpansion
cd /d "%~dp0"
if errorlevel 1 (
  echo [ERROR] Cannot change directory to the script location.
  pause
  exit /b 1
)
set "SCRIPT_DIR=%~dp0"
set "APP=house-land-system"
set "PORT=9001"
set "DBNAME=house_land"
set "MYSQL_PORT=3306"

rem ---- admin detection (elevated cmd has different CWD/PATH) ----
net session >nul 2>&1
if errorlevel 1 ( set "ADMIN=0" ) else ( set "ADMIN=1" )
if "!ADMIN!"=="1" (
  echo [INFO] Running as Administrator. If MariaDB fails to start, it is likely a
  echo        permission/lock issue with the existing data dir. Double-click is safer.
)

rem ---- Node: bundled Win7-safe runtime first, then system, then dev fallback ----
rem Win7 cannot load Node 22 - it statically imports GetSystemTimePreciseAsFileTime.
rem The bundled runtime is Node 16.20.2, so never prefer a newer system Node.
set "NODE_SKIP_PLATFORM_CHECK=1"
set "NODE_EXE="
if exist "%SCRIPT_DIR%runtime\node.exe" set "NODE_EXE=%SCRIPT_DIR%runtime\node.exe"
if not defined NODE_EXE (
  where node >nul 2>nul
  if not errorlevel 1 set "NODE_EXE=node"
)
if not defined NODE_EXE (
  if exist "C:/Users/Rain_Drop/.workbuddy/binaries/node/versions/22.22.2-6/node.exe" set "NODE_EXE=C:/Users/Rain_Drop/.workbuddy/binaries/node/versions/22.22.2-6/node.exe"
)
if not defined NODE_EXE (
  echo [ERROR] Node.js not found. Install Node 16+ or set NODE_EXE.
  pause
  exit /b 1
)
echo [%APP%] NODE_EXE=%NODE_EXE%

rem ---- Windows may reserve 9000/9001 dynamically (Hyper-V / WSL / winnat) ----
rem EACCES means the port is in the system excluded range; EADDRINUSE is left to
rem the existing "port already listening" check below (do not start a 2nd copy).
"%NODE_EXE%" -e "const n=require('net');const s=n.createServer();s.once('error',e=>process.exit(e.code==='EACCES'?2:1));s.listen(%PORT%,'0.0.0.0',()=>s.close(()=>process.exit(0)))" >nul 2>nul
if errorlevel 2 (
  set /a "PORT=PORT+100"
  echo [WARN] Default port is reserved by Windows; using fallback port !PORT! instead.
)
if not exist "%SCRIPT_DIR%data" mkdir "%SCRIPT_DIR%data" >nul 2>nul
> "%SCRIPT_DIR%data\active-port.txt" echo !PORT!

rem ---- dbconfig fallback ----
if not exist "%SCRIPT_DIR%data\dbconfig.json" (
  if not exist "%SCRIPT_DIR%data" mkdir "%SCRIPT_DIR%data"
  (
    echo {
    echo   "host": "127.0.0.1",
    echo   "port": %MYSQL_PORT%,
    echo   "user": "root",
    echo   "password": "",
    echo   "database": "%DBNAME%",
    echo   "charset": "utf8mb4",
    echo   "connectionLimit": 10
    echo }
  ) > "%SCRIPT_DIR%data\dbconfig.json"
)

rem ---- mysql2 dependency ----
if not exist "%SCRIPT_DIR%node_modules\mysql2" (
  echo [%APP%] Installing dependency mysql2...
  set "NPM_CMD=npm"
  where npm >nul 2>nul
  if errorlevel 1 (
    if exist "%SCRIPT_DIR%runtime\npm.cmd" ( set "NPM_CMD=%SCRIPT_DIR%runtime\npm.cmd" )
    if exist "C:/Users/Rain_Drop/.workbuddy/binaries/node/versions/22.22.2-6/npm.cmd" ( set "NPM_CMD=C:/Users/Rain_Drop/.workbuddy/binaries/node/versions/22.22.2-6/npm.cmd" )
  )
  call %NPM_CMD% install --no-audit --no-fund
  if errorlevel 1 ( echo [%APP%] npm install failed. & pause & exit /b 1 )
)

rem ---- Database engine: prefer bundled MySQL, then bundled MariaDB, else local MariaDB (dev) ----
set "MYSQL_PORT=3306"
set "ENGINE=mysql"
set "MYSQL_HOME=%SCRIPT_DIR%runtime\mysql"
if exist "%MYSQL_HOME%\bin\mysqld.exe" goto db_engine_ok
set "ENGINE=mariadb"
set "MYSQL_HOME=%SCRIPT_DIR%runtime\mariadb"
if exist "%MYSQL_HOME%\bin\mariadbd.exe" goto db_engine_ok
rem Dev fallback: local MariaDB install (Windows dev box)
set "ENGINE=mariadb"
set "MYSQL_HOME=C:/Users/Rain_Drop/mariadb/10.11.19/mariadb-10.11.19-winx64"
set "MYSQL_INI=C:/Users/Rain_Drop/mariadb/data/my.ini"
set "MYSQL_DATADIR=C:/Users/Rain_Drop/mariadb/data"
goto db_engine_ready
:db_engine_ok
set "MYSQL_DATADIR=%MYSQL_HOME%\data"
set "MYSQL_INI=%MYSQL_HOME%\my.ini"
:db_engine_ready
rem MySQL/MariaDB parse backslashes as escapes inside my.ini, so a path like
rem C:\foo\bar becomes C:foobar and the datadir is rejected. Use forward slashes.
set "MYSQL_DATADIR_FWD=!MYSQL_DATADIR:\=/!"
echo [%APP%] DB engine=%ENGINE% home=%MYSQL_HOME%

rem Don't trust a bare LISTENING line: a leftover/ghost process from a previous
rem run can briefly hold the port and then die, leaving the app unable to
rem connect. Only skip startup when the server genuinely answers a probe.
set "DB_UP=0"
netstat -ano | findstr ":%MYSQL_PORT%" | findstr "LISTENING" >nul
if not errorlevel 1 (
  if "%ENGINE%"=="mysql" (
    if exist "%MYSQL_HOME%\bin\mysql.exe" (
      "%MYSQL_HOME%\bin\mysql.exe" -u root -h 127.0.0.1 -P %MYSQL_PORT% -e "SELECT 1" >nul 2>nul
      if not errorlevel 1 set "DB_UP=1"
    ) else ( set "DB_UP=1" )
  ) else if exist "%MYSQL_HOME%\bin\mariadb.exe" (
    "%MYSQL_HOME%\bin\mariadb.exe" -u root -h 127.0.0.1 -P %MYSQL_PORT% -e "SELECT 1" >nul 2>nul
    if not errorlevel 1 set "DB_UP=1"
  ) else ( set "DB_UP=1" )
)
if "%DB_UP%"=="1" goto mysql_ready

if "%ENGINE%"=="mysql" (
  if not exist "!MYSQL_DATADIR!\mysql" (
    if not exist "!MYSQL_DATADIR!" mkdir "!MYSQL_DATADIR!"
    echo [%APP%] Initializing MySQL data directory - first run, please wait...
    rem Bootstrap TCP-capable root accounts (incl. root@127.0.0.1) so the app can
    rem connect over TCP with an empty password, using mysql_native_password for
    rem maximum client compatibility.
    (
      echo CREATE USER IF NOT EXISTS 'root'@'127.0.0.1' IDENTIFIED WITH mysql_native_password BY '';
      echo GRANT ALL PRIVILEGES ON *.* TO 'root'@'127.0.0.1' WITH GRANT OPTION;
      echo CREATE USER IF NOT EXISTS 'root'@'localhost' IDENTIFIED WITH mysql_native_password BY '';
      echo GRANT ALL PRIVILEGES ON *.* TO 'root'@'localhost' WITH GRANT OPTION;
      echo CREATE USER IF NOT EXISTS 'root'@'%%' IDENTIFIED WITH mysql_native_password BY '';
      echo GRANT ALL PRIVILEGES ON *.* TO 'root'@'%%' WITH GRANT OPTION;
      echo FLUSH PRIVILEGES;
    ) > "%SCRIPT_DIR%initdb-accounts.sql"
    "!MYSQL_HOME!\bin\mysqld.exe" --initialize-insecure --init-file="%SCRIPT_DIR%initdb-accounts.sql" --datadir="!MYSQL_DATADIR!" > "%SCRIPT_DIR%initdb-mysql.log" 2>&1
    if errorlevel 1 (
      echo [%APP%] MySQL data init failed. Log follows:
      type "%SCRIPT_DIR%initdb-mysql.log"
      echo [%APP%] Cleaning partial data dir so a re-run can retry cleanly...
      rmdir /s /q "!MYSQL_DATADIR!"
      pause
      exit /b 1
    )
  )
  if not exist "!MYSQL_INI!" (
    (
      echo [mysqld]
      echo port=%MYSQL_PORT%
      echo bind-address=127.0.0.1
      echo datadir=!MYSQL_DATADIR_FWD!
      echo character-set-server=utf8mb4
      echo collation-server=utf8mb4_unicode_ci
      echo [client]
      echo port=%MYSQL_PORT%
      echo default-character-set=utf8mb4
    ) > "!MYSQL_INI!"
  )
) else (
  if not exist "!MYSQL_DATADIR!\mysql" (
    if not exist "!MYSQL_DATADIR!" mkdir "!MYSQL_DATADIR!"
    echo [%APP%] Initializing MariaDB data directory - first run, please wait...
    "!MYSQL_HOME%\bin\mariadb-install-db.exe" --datadir="!MYSQL_DATADIR!" > "%SCRIPT_DIR%initdb-maria.log" 2>&1
    if errorlevel 1 (
      echo [%APP%] MariaDB data init failed. Log follows:
      type "%SCRIPT_DIR%initdb-maria.log"
      echo [%APP%] Cleaning partial data dir so a re-run can retry cleanly...
      rmdir /s /q "!MYSQL_DATADIR!"
      pause
      exit /b 1
    )
  )
  if not exist "!MYSQL_INI!" (
    (
      echo [mysqld]
      echo port=%MYSQL_PORT%
      echo datadir=!MYSQL_DATADIR_FWD!
      echo character-set-server=utf8mb4
      echo collation-server=utf8mb4_unicode_ci
      echo [client]
      echo port=%MYSQL_PORT%
      echo default-character-set=utf8mb4
    ) > "!MYSQL_INI!"
  )
)

if not exist "%MYSQL_HOME%\bin\mysqld.exe" (
  if not exist "%MYSQL_HOME%\bin\mariadbd.exe" (
    echo [%APP%] Database server not found at %MYSQL_HOME%\bin\
    pause
    exit /b 1
  )
)
echo [%APP%] Starting %ENGINE%...
rem Launch through a detached cmd. No output redirection here: that keeps
rem ShellExecute in use, so the process is NOT attached to this console and
rem survives after this window is closed.
if "%ENGINE%"=="mysql" (
  echo "%MYSQL_HOME%\bin\mysqld.exe" --defaults-file=%MYSQL_INI% > "%SCRIPT_DIR%run-db.bat"
) else (
  echo "%MYSQL_HOME%\bin\mariadbd.exe" --defaults-file=%MYSQL_INI% > "%SCRIPT_DIR%run-db.bat"
)
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','run-db.bat' -WorkingDirectory '%SCRIPT_DIR%' -WindowStyle Hidden" 2>nul
if errorlevel 1 (
  if "%ENGINE%"=="mysql" (
    powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath '%MYSQL_HOME%\bin\mysqld.exe' -ArgumentList '--defaults-file=%MYSQL_INI%' -WindowStyle Hidden" 2>nul
    if errorlevel 1 ( start "" /MIN "%MYSQL_HOME%\bin\mysqld.exe" --defaults-file=%MYSQL_INI% )
  ) else (
    powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath '%MYSQL_HOME%\bin\mariadbd.exe' -ArgumentList '--defaults-file=%MYSQL_INI%' -WindowStyle Hidden" 2>nul
    if errorlevel 1 ( start "" /MIN "%MYSQL_HOME%\bin\mariadbd.exe" --defaults-file=%MYSQL_INI% )
  )
)
set /a TRY=0
set "FALLBACK_DONE=0"
:wait_mysql
set /a TRY+=1
rem If the hidden powershell launch did not survive, retry once with legacy start.
if !TRY! EQU 25 (
  if "!FALLBACK_DONE!"=="0" (
    set "FALLBACK_DONE=1"
    echo [%APP%] %ENGINE% still not up, retrying with legacy start...
    if "%ENGINE%"=="mysql" ( start "" /MIN "%MYSQL_HOME%\bin\mysqld.exe" --defaults-file=%MYSQL_INI% )
    else ( start "" /MIN "%MYSQL_HOME%\bin\mariadbd.exe" --defaults-file=%MYSQL_INI% )
  )
)
if !TRY! gtr 90 (
  echo [%APP%] %ENGINE% start timed out.
  if exist "%MYSQL_HOME%\data\*.err" ( echo --- %ENGINE% error log --- & type "%MYSQL_HOME%\data\*.err" )
  pause
  exit /b 1
)
ping -n 2 127.0.0.1 >nul
netstat -ano | findstr ":%MYSQL_PORT%" | findstr "LISTENING" >nul
if errorlevel 1 goto wait_mysql
rem Port is listening. Verify it really accepts connections before starting Node,
rem otherwise Node exits immediately with "database unavailable" and we wait for nothing.
if exist "%MYSQL_HOME%\bin\mysql.exe" (
  "%MYSQL_HOME%\bin\mysql.exe" -u root -h 127.0.0.1 -P %MYSQL_PORT% -e "SELECT 1" >nul 2>nul
  if errorlevel 1 goto wait_mysql
) else if exist "%MYSQL_HOME%\bin\mariadb.exe" (
  "%MYSQL_HOME%\bin\mariadb.exe" -u root -h 127.0.0.1 -P %MYSQL_PORT% -e "SELECT 1" >nul 2>nul
  if errorlevel 1 goto wait_mysql
)
echo [%APP%] %ENGINE% is ready.
:mysql_ready

rem ---- ensure database schema (idempotent) ----
echo [%APP%] Ensuring database schema...
"%NODE_EXE%" "%SCRIPT_DIR%tools\init-db.js" > "%SCRIPT_DIR%initdb.log" 2>&1
if errorlevel 1 ( echo [%APP%] init-db warning, see %SCRIPT_DIR%initdb.log )

rem ---- firewall rule for LAN access (needs admin once; skipped if exists) ----
netsh advfirewall firewall show rule name="HouseLandSystem-!PORT!" >nul 2>nul
if errorlevel 1 (
  netsh advfirewall firewall add rule name="HouseLandSystem-!PORT!" dir=in action=allow protocol=TCP localport=!PORT! >nul 2>nul
  if errorlevel 1 (
    echo [WARN] Firewall rule not added. To allow LAN access, run this once as Admin, or manually:
    echo   netsh advfirewall firewall add rule name="HouseLandSystem-!PORT!" dir=in action=allow protocol=TCP localport=!PORT!
  ) else (
    echo [%APP%] Firewall rule added for LAN access on port 9001.
  )
)

rem ---- already serving on this port? ----
netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul
if not errorlevel 1 (
  echo [%APP%] Port %PORT% already listening, skip start.
  goto open
)

rem ---- build frontend with the target port baked in ----
echo [%APP%] Building frontend for port %PORT%...
"%NODE_EXE%" "%SCRIPT_DIR%tools\build-with-port.js" %PORT%
if errorlevel 1 goto build_failed
goto build_done
:build_failed
echo [%APP%] WARNING: frontend rebuild failed, using existing web\index.html
if exist "%SCRIPT_DIR%web\index.html" goto build_done
echo [%APP%] ERROR: web\index.html missing, cannot start. See the error above.
pause
exit /b 1
:build_done

rem ---- start node detached (survives after this window closes) ----
echo [%APP%] Starting server on port %PORT%...
rem clear old logs so any content belongs to THIS run only
if exist "%SCRIPT_DIR%server.err" del /q "%SCRIPT_DIR%server.err"
if exist "%SCRIPT_DIR%server.log" del /q "%SCRIPT_DIR%server.log"
echo @echo off > "%SCRIPT_DIR%run-node.bat"
echo cd /d "%SCRIPT_DIR%" >> "%SCRIPT_DIR%run-node.bat"
echo set "HOST=0.0.0.0" >> "%SCRIPT_DIR%run-node.bat"
echo set "NODE_SKIP_PLATFORM_CHECK=1" >> "%SCRIPT_DIR%run-node.bat"
echo "%NODE_EXE%" server\server.js ^> server.log 2^>^&1 >> "%SCRIPT_DIR%run-node.bat"
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath 'cmd.exe' -ArgumentList '/c','run-node.bat' -WorkingDirectory '%SCRIPT_DIR%' -WindowStyle Hidden" 2>nul
if errorlevel 1 (
  set "HOST=0.0.0.0"
  powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath '%NODE_EXE%' -ArgumentList '%SCRIPT_DIR%server\server.js' -WorkingDirectory '%SCRIPT_DIR%' -WindowStyle Hidden" 2>nul
  if errorlevel 1 ( start "" /MIN "%NODE_EXE%" "%SCRIPT_DIR%server\server.js" )
)
rem Give node a moment. If it dies at once (e.g. database unavailable), show the
rem real error immediately instead of waiting for the full timeout.
ping -n 8 127.0.0.1 >nul
netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul
if not errorlevel 1 goto server_ready
rem Node writes its startup/error messages to stdout, so server.log is the real source.
if exist "%SCRIPT_DIR%server.log" (
  findstr /r "." "%SCRIPT_DIR%server.log" >nul
  if not errorlevel 1 (
    echo [%APP%] Server failed to start. Output of server.log:
    type "%SCRIPT_DIR%server.log"
    pause
    exit /b 1
  )
)
set /a TRY=0
:wait_web
set /a TRY+=1
if !TRY! gtr 60 (
  echo [%APP%] Server start timed out. See %SCRIPT_DIR%server.log / server.err
  if exist "%SCRIPT_DIR%server.err" ( echo --- server.err --- & type "%SCRIPT_DIR%server.err" )
  pause
  exit /b 1
)
ping -n 2 127.0.0.1 >nul
netstat -ano | findstr ":%PORT%" | findstr "LISTENING" >nul
if errorlevel 1 goto wait_web
:server_ready
echo [%APP%] Server ready: http://127.0.0.1:%PORT%/

rem ---- tray icon: skipped when called by the tray itself or by restart.bat ----
if not defined WB_RESTART (
  powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath 'powershell.exe' -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','%SCRIPT_DIR%tools\tray\tray.ps1' -WindowStyle Hidden" >nul 2>nul
)

:open
rem Set by the restart script: skip its browser tab and prompt.
if defined WB_RESTART goto silent_done
start "" http://127.0.0.1:%PORT%/
echo.
echo ============================================================
echo  %APP% started. Services are running in the background.
echo  URL: http://127.0.0.1:%PORT%/
echo  The browser has been opened.
echo  Press any key to close this window; services keep running.
echo ============================================================
pause >nul
:silent_done
endlocal
exit /b 0
