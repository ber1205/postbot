@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "PORT=17892"
if not "%STREAMX_PORT%"=="" set "PORT=%STREAMX_PORT%"
set "URL=http://127.0.0.1:%PORT%"

rem --- If a StreamX Agent is already running on this port, just open the local page ---
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri '%URL%/local/health' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } } catch {}; exit 1"
if not errorlevel 1 goto :already_running

where node >nul 2>nul
if errorlevel 1 goto :no_node

if not exist "apps\agent\src\main.js" goto :missing_files

echo ======================================
echo  StreamX Agent
echo  Local page: %URL%
echo  Console:    https://streamx.cc.cd/console/
echo  Press Ctrl+C to stop
echo ======================================

rem --- Open the local page only after /local/health responds ---
start "" powershell -NoProfile -WindowStyle Hidden -Command "for ($i = 0; $i -lt 60; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri '%URL%/local/health' -TimeoutSec 1; if ($r.StatusCode -eq 200) { break } } catch {}; Start-Sleep -Milliseconds 500 }; Start-Process '%URL%'"

node "apps\agent\src\main.js"
set "CODE=%ERRORLEVEL%"

echo.
echo [StreamX] Agent exited with code %CODE%.
if not "%CODE%"=="0" (
  echo [StreamX] If port %PORT% is already in use, close the other StreamX window,
  echo [StreamX] or run:  set STREAMX_PORT=17893  before starting start.bat
)
pause
exit /b %CODE%

:already_running
echo ======================================
echo  StreamX Agent is already running.
echo  Opening local page: %URL%
echo ======================================
start "" "%URL%"
timeout /t 2 >nul
exit /b 0

:no_node
echo [StreamX] Node.js 20+ was not found.
echo Please install Node.js from https://nodejs.org/ , or use the offline full package
echo (streamx-agent-full.zip) which includes the Chrome for Testing runtime.
pause
exit /b 1

:missing_files
echo [StreamX] Program files are incomplete.
echo Please extract the whole package to a normal folder and run start.bat again.
pause
exit /b 1
