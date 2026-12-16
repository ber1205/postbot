@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "PORT=17890"
if not "%POSTBOT_PORT%"=="" set "PORT=%POSTBOT_PORT%"
set "URL=http://127.0.0.1:%PORT%"

rem --- If a control plane is already running on this port, just open the console ---
powershell -NoProfile -Command "try { $r = Invoke-WebRequest -UseBasicParsing -Uri '%URL%/api/health' -TimeoutSec 2; if ($r.StatusCode -eq 200) { exit 0 } } catch {}; exit 1"
if not errorlevel 1 goto :already_running

where node >nul 2>nul
if errorlevel 1 goto :no_node

if not exist "apps\control\src\main.ts" goto :missing_files

echo ======================================
echo  PostBot Local
echo  Console:   %URL%
echo  Extension: extension\build\chrome-mv3-prod
echo  Press Ctrl+C to stop
echo ======================================

rem --- Open the console only after /api/health responds ---
start "" powershell -NoProfile -WindowStyle Hidden -Command "for ($i = 0; $i -lt 40; $i++) { try { $r = Invoke-WebRequest -UseBasicParsing -Uri '%URL%/api/health' -TimeoutSec 1; if ($r.StatusCode -eq 200) { break } } catch {}; Start-Sleep -Milliseconds 500 }; Start-Process '%URL%'"

node "apps\control\src\main.ts"
set "CODE=%ERRORLEVEL%"

echo.
echo [PostBot] control plane exited with code %CODE%.
if not "%CODE%"=="0" (
  echo [PostBot] If port %PORT% is already in use, close the other PostBot window,
  echo [PostBot] or run:  set POSTBOT_PORT=17891  before starting start.bat
)
pause
exit /b %CODE%

:already_running
echo ======================================
echo  PostBot is already running.
echo  Opening console: %URL%
echo ======================================
start "" "%URL%"
timeout /t 2 >nul
exit /b 0

:no_node
echo [PostBot] Node.js 22+ was not found.
echo Please install Node.js from https://nodejs.org/ , or use the portable package
echo (PostBot-Local-win-x64.zip) which includes its own Node runtime.
pause
exit /b 1

:missing_files
echo [PostBot] Program files are incomplete.
echo Please extract the whole package to a normal folder and run start.bat again.
pause
exit /b 1
